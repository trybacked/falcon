import { and, eq, inArray, lte, lt, sql } from "drizzle-orm";
import type { AppContext } from "../context";
import { processingJobs } from "../db/schema";

export type JobRow = typeof processingJobs.$inferSelect;
export type JobType = JobRow["type"];

/** A failure that retrying cannot fix (bad file, missing configuration). */
export class PermanentJobError extends Error {}

const STALE_LOCK_MS = 10 * 60_000;

/**
 * Idempotent: one job per (asset, type). Re-submitting returns the existing job
 * unless it failed, in which case it is re-queued.
 */
export async function enqueueJob(
  ctx: AppContext,
  job: { workspaceId: string; sessionId: string; assetId: string; type: JobType },
) {
  const inserted = await ctx.db
    .insert(processingJobs)
    .values({ ...job, maxAttempts: ctx.config.JOB_MAX_ATTEMPTS })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return inserted[0];
  const [existing] = await ctx.db
    .select()
    .from(processingJobs)
    .where(and(eq(processingJobs.assetId, job.assetId), eq(processingJobs.type, job.type)));
  if (existing && existing.status === "failed") return retryJob(ctx, existing.id);
  return existing!;
}

export async function retryJob(ctx: AppContext, jobId: string) {
  const [row] = await ctx.db
    .update(processingJobs)
    .set({ status: "queued", attempts: 0, lastError: null, stage: null, runAfter: new Date(), lockedAt: null, updatedAt: new Date() })
    .where(and(eq(processingJobs.id, jobId), eq(processingJobs.status, "failed")))
    .returning();
  if (row) return row;
  const [current] = await ctx.db.select().from(processingJobs).where(eq(processingJobs.id, jobId));
  return current!;
}

/**
 * Foreground runs own the archive exclusively: anything still "running" belongs to an interrupted
 * process, and queued retries may start now instead of waiting for their backoff.
 */
export async function reviveJobs(ctx: AppContext) {
  await ctx.db
    .update(processingJobs)
    .set({ status: "queued", lockedAt: null, runAfter: new Date(), updatedAt: new Date() })
    .where(inArray(processingJobs.status, ["running", "queued"]));
}

/** Re-queues jobs whose worker died mid-run. */
export async function recoverStaleJobs(ctx: AppContext) {
  const cutoff = new Date(Date.now() - STALE_LOCK_MS);
  await ctx.db
    .update(processingJobs)
    .set({ status: "queued", lockedAt: null, updatedAt: new Date() })
    .where(and(eq(processingJobs.status, "running"), lt(processingJobs.lockedAt, cutoff)));
}

export async function claimNextJob(ctx: AppContext): Promise<JobRow | null> {
  return ctx.db.transaction(async (tx) => {
    const [next] = await tx
      .select()
      .from(processingJobs)
      .where(and(eq(processingJobs.status, "queued"), lte(processingJobs.runAfter, new Date())))
      .orderBy(processingJobs.createdAt)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!next) return null;
    const [claimed] = await tx
      .update(processingJobs)
      .set({ status: "running", attempts: sql`${processingJobs.attempts} + 1`, lockedAt: new Date(), updatedAt: new Date() })
      .where(eq(processingJobs.id, next.id))
      .returning();
    return claimed!;
  });
}

export async function setStage(ctx: AppContext, jobId: string, stage: string) {
  await ctx.db.update(processingJobs).set({ stage, updatedAt: new Date() }).where(eq(processingJobs.id, jobId));
}

export async function markSucceeded(ctx: AppContext, jobId: string) {
  await ctx.db
    .update(processingJobs)
    .set({ status: "succeeded", stage: null, lastError: null, lockedAt: null, updatedAt: new Date() })
    .where(eq(processingJobs.id, jobId));
}

export async function markFailed(ctx: AppContext, job: JobRow, error: string, permanent: boolean) {
  const exhausted = permanent || job.attempts >= job.maxAttempts;
  await ctx.db
    .update(processingJobs)
    .set({
      status: exhausted ? "failed" : "queued",
      lastError: error.slice(0, 1000),
      lockedAt: null,
      runAfter: new Date(Date.now() + 2 ** job.attempts * 2000),
      updatedAt: new Date(),
    })
    .where(eq(processingJobs.id, job.id));
}
