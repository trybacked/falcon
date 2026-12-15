import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "@/infrastructure/context";
import { evidence, messages, teachingSessions } from "@/infrastructure/db/schema";
import { applyProposal, loadSkillRow } from "@/modules/anchor/service";
import { parseSkillContent } from "@/modules/anchor/schema";
import type { Principal } from "@/modules/auth/service";
import { requireUser } from "@/modules/auth/service";
import { appendUserMessage, createSession, loadSession, type SessionRow } from "@/modules/sessions/service";
import { aliasDraft, buildAliases, resolveProposal } from "@/modules/sessions/evidence";
import { AppError } from "@/shared/errors";

export const messageInput = z.object({ content: z.string().trim().min(1).max(8000).optional() });

export interface TurnResult {
  assistantMessage: { id: string; content: string; provider: string | null };
  draftRevision: number;
  newConflicts: number;
}

/**
 * One interviewer turn: asks the provider for an updated draft + the next focused question,
 * merges the draft without overwriting confirmed claims, and persists the reply.
 */
export async function runTurn(
  ctx: AppContext,
  session: SessionRow,
  trigger: "message" | "analysis",
  userId: string | null,
): Promise<TurnResult> {
  const skill = await loadSkillRow(ctx.db, session.workspaceId, session.skillId);
  const aliases = await buildAliases(ctx.db, skill.id);
  const history = await ctx.db.select().from(messages).where(eq(messages.sessionId, session.id)).orderBy(asc(messages.seq));
  const messageEvidence = await ctx.db
    .select({ id: evidence.id, messageId: evidence.messageId })
    .from(evidence)
    .where(and(eq(evidence.sessionId, session.id), eq(evidence.skillId, skill.id)));
  const evidenceByMessage = new Map(messageEvidence.filter((e) => e.messageId).map((e) => [e.messageId!, e.id]));

  const output = await ctx.providers.interview.turn({
    draft: aliasDraft(parseSkillContent(skill.draft), aliases),
    history: history
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
        evidenceRef: m.role === "user" ? aliases.toAlias.get(evidenceByMessage.get(m.id) ?? "") : undefined,
      })),
    evidence: aliases.views,
    trigger,
    mode: session.mode,
    locale: session.locale,
  });

  const applied = await applyProposal(ctx, skill.id, resolveProposal(output.proposal, aliases), {
    source: trigger === "analysis" ? "analysis" : session.kind === "correction" ? "correction" : "interview",
    sessionId: session.id,
    userId,
    allowedEvidenceIds: new Set(aliases.toId.values()),
  });
  const [assistant] = await ctx.db
    .insert(messages)
    .values({ sessionId: session.id, role: "assistant", content: output.reply, provider: ctx.providers.id })
    .returning();
  await ctx.db.update(teachingSessions).set({ updatedAt: new Date() }).where(eq(teachingSessions.id, session.id));
  return {
    assistantMessage: { id: assistant!.id, content: assistant!.content, provider: assistant!.provider },
    draftRevision: applied.draftRevision,
    newConflicts: applied.newConflicts,
  };
}

/** Posts a user message (or re-runs the last turn when `content` is omitted) and returns the reply. */
export async function postMessage(ctx: AppContext, principal: Principal, sessionId: string, raw: unknown) {
  const userId = requireUser(principal);
  const { content } = messageInput.parse(raw);
  const session = await loadSession(ctx.db, principal.workspaceId, sessionId);
  let userMessageId: string | null = null;
  if (content) {
    const created = await appendUserMessage(ctx, session, userId, content, {
      evidenceKind: session.kind === "correction" ? "correction" : "message",
      label: session.kind === "correction" ? "correction" : undefined,
    });
    userMessageId = created.message.id;
  } else {
    const last = await ctx.db.select().from(messages).where(eq(messages.sessionId, sessionId)).orderBy(asc(messages.seq));
    if (last.at(-1)?.role !== "user") throw new AppError("bad_request", "Nessun messaggio in attesa di risposta");
  }
  const turn = await runTurn(ctx, session, "message", userId);
  return { userMessageId, ...turn };
}

export const startInput = z.object({
  goal: z.string().trim(),
  mode: z.enum(["show", "explain"]),
  skillId: z.string().uuid().optional(),
});

/** Creates a session (new skill or supplementing an existing one) and answers the first message. */
export async function startTeaching(
  ctx: AppContext,
  principal: Principal,
  raw: unknown,
  locale: "it" | "en",
  kind: "teaching" | "correction" = "teaching",
) {
  const session = await createSession(ctx, principal, raw, { locale, kind });
  const goal = startInput.parse(raw).goal.trim();
  const userId = requireUser(principal);
  await appendUserMessage(
    ctx,
    session,
    userId,
    goal,
    kind === "correction" ? { evidenceKind: "correction", label: "correction" } : {},
  );
  try {
    const turn = await runTurn(ctx, session, "message", userId);
    return { sessionId: session.id, skillId: session.skillId, reply: turn.assistantMessage, error: null };
  } catch (error) {
    // The session and the user's message are kept: the user can retry once the provider works.
    if (error instanceof AppError) return { sessionId: session.id, skillId: session.skillId, reply: null, error: { code: error.code, message: error.message } };
    throw error;
  }
}
