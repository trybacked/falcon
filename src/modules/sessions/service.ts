import { and, asc, desc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "@/infrastructure/context";
import type { Db } from "@/infrastructure/db/client";
import { assets, evidence, messages, processingJobs, skills, teachingSessions } from "@/infrastructure/db/schema";
import { createSkill, deriveStatus, loadSkillRow } from "@/modules/anchor/service";
import type { Principal } from "@/modules/auth/service";
import { requireUser } from "@/modules/auth/service";
import { notFound } from "@/shared/errors";

export const createSessionInput = z.object({
  goal: z.string().trim().min(3, "Descrivi cosa vuoi insegnare").max(4000),
  mode: z.enum(["show", "explain"]),
  skillId: z.string().uuid().optional(),
});

export type SessionRow = typeof teachingSessions.$inferSelect;

export async function loadSession(db: Db, workspaceId: string, id: string): Promise<SessionRow> {
  const [row] = await db
    .select()
    .from(teachingSessions)
    .where(and(eq(teachingSessions.id, id), eq(teachingSessions.workspaceId, workspaceId)));
  if (!row) throw notFound("Sessione");
  return row;
}

const titleFrom = (goal: string) => goal.split(/\r?\n/)[0]!.trim().slice(0, 80);

export async function createSession(
  ctx: AppContext,
  principal: Principal,
  raw: unknown,
  opts: { locale: "it" | "en"; kind?: "teaching" | "correction" } = { locale: "it" },
) {
  const userId = requireUser(principal);
  const input = createSessionInput.parse(raw);
  const skill = input.skillId
    ? await loadSkillRow(ctx.db, principal.workspaceId, input.skillId)
    : await createSkill(ctx, principal.workspaceId, userId, titleFrom(input.goal));
  const [session] = await ctx.db
    .insert(teachingSessions)
    .values({
      workspaceId: principal.workspaceId,
      skillId: skill.id,
      title: titleFrom(input.goal),
      mode: input.mode,
      kind: opts.kind ?? "teaching",
      locale: opts.locale,
      createdBy: userId,
    })
    .returning();
  return session!;
}

export async function listSessions(ctx: AppContext, principal: Principal) {
  return ctx.db
    .select({
      id: teachingSessions.id,
      title: teachingSessions.title,
      mode: teachingSessions.mode,
      kind: teachingSessions.kind,
      skillId: teachingSessions.skillId,
      skillName: skills.name,
      updatedAt: teachingSessions.updatedAt,
    })
    .from(teachingSessions)
    .innerJoin(skills, eq(skills.id, teachingSessions.skillId))
    .where(eq(teachingSessions.workspaceId, principal.workspaceId))
    .orderBy(desc(teachingSessions.updatedAt));
}

export async function getSession(ctx: AppContext, principal: Principal, id: string) {
  const session = await loadSession(ctx.db, principal.workspaceId, id);
  const skill = await loadSkillRow(ctx.db, principal.workspaceId, session.skillId);
  const [msgs, files, jobs] = await Promise.all([
    ctx.db.select().from(messages).where(eq(messages.sessionId, id)).orderBy(asc(messages.seq)),
    ctx.db
      .select()
      .from(assets)
      .where(and(eq(assets.sessionId, id), ne(assets.kind, "frame")))
      .orderBy(asc(assets.createdAt)),
    ctx.db.select().from(processingJobs).where(eq(processingJobs.sessionId, id)).orderBy(asc(processingJobs.createdAt)),
  ]);
  return {
    session: { id: session.id, title: session.title, mode: session.mode, kind: session.kind, createdAt: session.createdAt },
    skill: { id: skill.id, name: skill.name, status: deriveStatus(skill, 0), draftRevision: skill.draftRevision },
    messages: msgs.map((m) => ({ id: m.id, role: m.role, content: m.content, provider: m.provider, createdAt: m.createdAt })),
    assets: files.map((a) => ({
      id: a.id,
      kind: a.kind,
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      expectedSize: a.expectedSize,
      durationMs: a.durationMs,
      status: a.status,
      createdAt: a.createdAt,
      processedAt: a.processedAt,
    })),
    jobs: jobs.map((j) => ({
      id: j.id,
      assetId: j.assetId,
      type: j.type,
      status: j.status,
      stage: j.stage,
      attempts: j.attempts,
      maxAttempts: j.maxAttempts,
      lastError: j.lastError,
    })),
  };
}

/** Stores a user message and the evidence record that lets draft claims cite it. */
export async function appendUserMessage(
  ctx: AppContext,
  session: SessionRow,
  userId: string | null,
  content: string,
  opts: { evidenceKind?: "message" | "correction" | "transcript"; label?: string; assetId?: string } = {},
) {
  const [message] = await ctx.db.insert(messages).values({ sessionId: session.id, role: "user", content, authorId: userId }).returning();
  const userCount = (await ctx.db.select({ id: messages.id }).from(messages).where(and(eq(messages.sessionId, session.id), eq(messages.role, "user")))).length;
  const [ev] = await ctx.db
    .insert(evidence)
    .values({
      workspaceId: session.workspaceId,
      skillId: session.skillId,
      sessionId: session.id,
      messageId: message!.id,
      assetId: opts.assetId,
      kind: opts.evidenceKind ?? "message",
      label: opts.label ?? `message:${userCount}`,
      excerpt: content,
    })
    .returning();
  await ctx.db.update(teachingSessions).set({ updatedAt: new Date() }).where(eq(teachingSessions.id, session.id));
  return { message: message!, evidence: ev! };
}

export async function deleteSession(ctx: AppContext, principal: Principal, id: string) {
  requireUser(principal);
  const session = await loadSession(ctx.db, principal.workspaceId, id);
  // Evidence rows stay as tombstones so published versions keep consistent provenance metadata.
  await ctx.db.update(evidence).set({ available: false, excerpt: null }).where(eq(evidence.sessionId, id));
  await ctx.db.delete(teachingSessions).where(eq(teachingSessions.id, id));
  await ctx.storage.deletePrefix(`${session.workspaceId}/${session.skillId}/${session.id}`);
}
