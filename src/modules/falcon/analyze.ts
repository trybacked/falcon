import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "@/infrastructure/context";
import { assets, processingJobs } from "@/infrastructure/db/schema";
import { enqueueJob, retryJob, type JobType } from "@/infrastructure/worker/queue";
import type { Principal } from "@/modules/auth/service";
import { requireUser } from "@/modules/auth/service";
import { loadSession } from "@/modules/sessions/service";
import { AppError, notFound } from "@/shared/errors";

const JOB_FOR_KIND: Record<"recording" | "document" | "voice_note", JobType> = {
  recording: "process_recording",
  document: "ingest_document",
  voice_note: "transcribe_voice_note",
};

export const analyzeInput = z.object({ assetId: z.string().uuid().optional() });

/**
 * Queues processing for uploaded files that have not been processed yet. Idempotent: an asset is
 * never queued twice, and a failed job is only re-queued when this is called again explicitly.
 */
export async function analyzeSession(ctx: AppContext, principal: Principal, sessionId: string, raw: unknown) {
  requireUser(principal);
  const { assetId } = analyzeInput.parse(raw ?? {});
  const session = await loadSession(ctx.db, principal.workspaceId, sessionId);
  const candidates = await ctx.db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.sessionId, session.id),
        inArray(assets.kind, ["recording", "document", "voice_note"]),
        inArray(assets.status, ["ready", "failed", "processed"]),
        ...(assetId ? [eq(assets.id, assetId)] : []),
      ),
    );
  if (assetId && !candidates.length) throw notFound("File pronto per l'analisi");
  if (!candidates.length) throw new AppError("bad_request", "Nessun file pronto da analizzare");
  const jobs = [];
  for (const asset of candidates) {
    if (asset.status === "processed" && !assetId) continue;
    jobs.push(
      await enqueueJob(ctx, {
        workspaceId: session.workspaceId,
        sessionId: session.id,
        assetId: asset.id,
        type: JOB_FOR_KIND[asset.kind as keyof typeof JOB_FOR_KIND],
      }),
    );
  }
  return { jobs: jobs.map((j) => ({ id: j.id, assetId: j.assetId, type: j.type, status: j.status })) };
}

export async function retryProcessingJob(ctx: AppContext, principal: Principal, sessionId: string, jobId: string) {
  requireUser(principal);
  await loadSession(ctx.db, principal.workspaceId, sessionId);
  const [job] = await ctx.db
    .select()
    .from(processingJobs)
    .where(and(eq(processingJobs.id, jobId), eq(processingJobs.sessionId, sessionId), eq(processingJobs.workspaceId, principal.workspaceId)));
  if (!job) throw notFound("Elaborazione");
  const retried = await retryJob(ctx, job.id);
  return { id: retried.id, status: retried.status };
}
