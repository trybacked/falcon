import { open, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { drainJobs, type JobOutcome } from "@/infrastructure/worker/worker";
import { analyzeSession, retryProcessingJob } from "@/modules/falcon/analyze";
import { completeUpload, createUpload, putChunk, type AssetKind } from "@/modules/sessions/assets";
import { getSession } from "@/modules/sessions/service";
import { AppError } from "@/shared/errors";
import { UsageError } from "./errors";
import type { Workspace } from "./runtime";

interface FileType {
  kind: AssetKind;
  mimeType: string;
}

const FILE_TYPES: Record<string, FileType> = {
  ".mp4": { kind: "recording", mimeType: "video/mp4" },
  ".mov": { kind: "recording", mimeType: "video/mp4" },
  ".m4v": { kind: "recording", mimeType: "video/mp4" },
  ".webm": { kind: "recording", mimeType: "video/webm" },
  ".mkv": { kind: "recording", mimeType: "video/x-matroska" },
  ".txt": { kind: "document", mimeType: "text/plain" },
  ".md": { kind: "document", mimeType: "text/markdown" },
  ".markdown": { kind: "document", mimeType: "text/markdown" },
  ".pdf": { kind: "document", mimeType: "application/pdf" },
  ".mp3": { kind: "voice_note", mimeType: "audio/mpeg" },
  ".wav": { kind: "voice_note", mimeType: "audio/wav" },
  ".ogg": { kind: "voice_note", mimeType: "audio/ogg" },
  ".m4a": { kind: "voice_note", mimeType: "audio/mp4" },
};

/** Validates a local file (known type, exists, not empty) before anything is created for it. */
export async function inspectFile(ws: Workspace, path: string): Promise<FileType & { size: number }> {
  const type = FILE_TYPES[extname(path).toLowerCase()];
  if (!type) throw new UsageError(ws.t("import.unsupported", { file: basename(path), types: Object.keys(FILE_TYPES).join(" ") }));
  const size = await stat(path).then(
    (s) => s.size,
    () => {
      throw new AppError("not_found", ws.t("error.notFound", { noun: ws.t("noun.file"), ref: path }));
    },
  );
  if (size === 0) throw new UsageError(ws.t("import.empty", { file: basename(path) }));
  return { ...type, size };
}

/** Stores a local file in the archive through the same chunked path every client uses. */
export async function uploadFile(ws: Workspace, sessionId: string, path: string) {
  const { size, ...type } = await inspectFile(ws, path);
  const { asset, chunkBytes, chunkCount } = await createUpload(ws.ctx, ws.principal, sessionId, { ...type, name: basename(path), size });
  const handle = await open(path, "r");
  try {
    for (let index = 0; index < chunkCount; index += 1) {
      const length = Math.min(chunkBytes, size - index * chunkBytes);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, index * chunkBytes);
      await putChunk(ws.ctx, ws.principal, asset.id, index, buffer);
    }
  } finally {
    await handle.close();
  }
  return completeUpload(ws.ctx, ws.principal, asset.id);
}

/** Runs every queued job in the foreground, reporting progress on stderr. */
export async function runPendingJobs(ws: Workspace): Promise<JobOutcome[]> {
  const outcomes: JobOutcome[] = [];
  ws.out.note(ws.t("jobs.running"));
  await drainJobs(ws.ctx, (outcome) => {
    outcomes.push(outcome);
    if (outcome.status === "succeeded") ws.out.success(ws.t("jobs.done", { type: outcome.job.type }));
    else ws.out.fail(ws.t("jobs.failed", { type: outcome.job.type, error: outcome.error ?? "" }));
  });
  return outcomes;
}

/** Uploads files into a session, then analyzes them. Returns the job outcomes. */
export async function ingestFiles(ws: Workspace, sessionId: string, paths: string[]): Promise<JobOutcome[]> {
  for (const path of paths) {
    const asset = await uploadFile(ws, sessionId, path);
    ws.out.success(ws.t("import.stored", { file: asset.name, kind: asset.kind }));
  }
  await analyzeSession(ws.ctx, ws.principal, sessionId, {});
  return runPendingJobs(ws);
}

/** Re-queues failed jobs of a session and runs whatever is pending (resume after an interruption). */
export async function resumeJobs(ws: Workspace, sessionId: string): Promise<JobOutcome[]> {
  const { jobs } = await getSession(ws.ctx, ws.principal, sessionId);
  for (const job of jobs.filter((j) => j.status === "failed")) await retryProcessingJob(ws.ctx, ws.principal, sessionId, job.id);
  return jobs.some((j) => j.status !== "succeeded") ? runPendingJobs(ws) : [];
}