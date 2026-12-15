import { ingestDocument, transcribeVoiceNote } from "@/modules/falcon/documents";
import { processRecording } from "@/modules/falcon/capture";
import { AppError } from "@/shared/errors";
import type { AppContext } from "../context";
import { claimNextJob, markFailed, markSucceeded, PermanentJobError, recoverStaleJobs, reviveJobs, type JobRow, type JobType } from "./queue";

type Handler = (ctx: AppContext, job: JobRow) => Promise<void>;

const HANDLERS: Record<JobType, Handler> = {
  process_recording: processRecording,
  ingest_document: ingestDocument,
  transcribe_voice_note: transcribeVoiceNote,
};

const userMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface JobOutcome {
  job: JobRow;
  status: "succeeded" | "failed";
  error?: string;
}

export type JobObserver = (outcome: JobOutcome) => void;

/** Runs the next queued job. Returns null when the queue is empty. */
export async function processNextJob(ctx: AppContext): Promise<JobOutcome | null> {
  await recoverStaleJobs(ctx);
  const job = await claimNextJob(ctx);
  if (!job) return null;
  try {
    await HANDLERS[job.type](ctx, job);
    await markSucceeded(ctx, job.id);
    return { job, status: "succeeded" };
  } catch (error) {
    // Configuration/approval problems and invalid input cannot be fixed by retrying.
    const permanent =
      error instanceof PermanentJobError ||
      (error instanceof AppError && ["provider_not_approved", "provider_unavailable", "not_found", "bad_request"].includes(error.code));
    await markFailed(ctx, job, userMessage(error), permanent);
    return { job, status: "failed", error: userMessage(error) };
  }
}

/** Runs queued jobs in the foreground until the queue is empty. Retries of a failed job come back as new outcomes. */
export async function drainJobs(ctx: AppContext, onJob?: JobObserver, limit = 100): Promise<number> {
  await reviveJobs(ctx);
  let n = 0;
  while (n < limit) {
    const outcome = await processNextJob(ctx);
    if (!outcome) break;
    onJob?.(outcome);
    n += 1;
  }
  return n;
}
