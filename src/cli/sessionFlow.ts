import type { JobOutcome } from "@/infrastructure/worker/worker";
import { appendUserMessage, createSession, loadSession } from "@/modules/sessions/service";
import { requireUser } from "@/modules/auth/service";
import { converse, type ConversationResult } from "./chat";
import { readText } from "./input";
import { ingestFiles } from "./ingest";
import { resolveSession, resolveSkill } from "./resolve";
import type { Workspace } from "./runtime";

export interface SessionTarget {
  /** Existing session to add to. */
  session?: string;
  /** Otherwise a new "show" session is created with this goal (or `fallbackGoal`). */
  goal?: string;
  file?: string;
  skill?: string;
  fallbackGoal: string;
}

/** The session files will be added to: an existing one, or a new one that starts with the user's goal. */
export async function openSession(ws: Workspace, target: SessionTarget): Promise<string> {
  if (target.session) return (await resolveSession(ws, target.session)).id;
  const goal =
    (await readText(ws, { text: target.goal, file: target.file, prompt: ws.t("teach.askGoal"), required: false })) || target.fallbackGoal;
  const skillId = target.skill ? (await resolveSkill(ws, target.skill)).id : undefined;
  const session = await createSession(ws.ctx, ws.principal, { goal, mode: "show", skillId }, { locale: ws.locale });
  await appendUserMessage(ws.ctx, session, requireUser(ws.principal), goal);
  return session.id;
}

export interface FileSessionResult extends ConversationResult {
  jobs: { type: string; status: JobOutcome["status"]; error?: string }[];
}

const summarize = (outcomes: JobOutcome[]) =>
  outcomes.map((o) => ({ type: o.job.type, status: o.status, ...(o.error ? { error: o.error } : {}) }));

/**
 * Stores and analyzes files, then hands over to the interview so the user can answer the follow-up
 * questions. When processing failed the conversation is skipped: `falcon resume` retries the jobs.
 */
export async function ingestAndConverse(ws: Workspace, sessionId: string, files: string[]): Promise<FileSessionResult> {
  const outcomes = await ingestFiles(ws, sessionId, files);
  const { skillId } = await loadSession(ws.ctx.db, ws.principal.workspaceId, sessionId);
  if (outcomes.some((o) => o.status === "failed")) {
    ws.out.warn(ws.t("jobs.retryHint", { id: sessionId }));
    return { sessionId, skillId, replies: [], jobs: summarize(outcomes) };
  }
  return { ...(await converse(ws, sessionId)), jobs: summarize(outcomes) };
}