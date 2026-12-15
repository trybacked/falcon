import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { AppContext } from "@/infrastructure/context";
import { assets, evidence } from "@/infrastructure/db/schema";
import type { FrameObservation } from "@/infrastructure/providers/ports";
import { PermanentJobError, setStage, type JobRow } from "@/infrastructure/worker/queue";
import { addEvidence } from "@/modules/sessions/evidence";
import { assetPrefix, loadAssetForJob } from "@/modules/sessions/assets";
import { loadSession } from "@/modules/sessions/service";
import { extractAudio, extractIntervalFrames, extractSceneFrames, probe } from "./ffmpeg";
import { runTurn } from "./interview";

interface FrameCandidate {
  timestampMs: number;
  file: string;
  reason: "interval" | "change";
}

const MIN_GAP_MS = 1000;
const ANALYSIS_BATCH = 12;

/** Merges interval and scene-change frames, drops near-duplicates and caps the total. */
export function selectFrames(interval: FrameCandidate[], scenes: FrameCandidate[], max: number): FrameCandidate[] {
  const all = [...interval, ...scenes].sort((a, b) => a.timestampMs - b.timestampMs);
  const kept: FrameCandidate[] = [];
  for (const frame of all) {
    const previous = kept.at(-1);
    if (previous && frame.timestampMs - previous.timestampMs < MIN_GAP_MS) {
      if (frame.reason === "change" && previous.reason === "interval") kept[kept.length - 1] = frame;
      continue;
    }
    kept.push(frame);
  }
  if (kept.length <= max) return kept;
  const step = kept.length / max;
  return Array.from({ length: max }, (_, i) => kept[Math.floor(i * step)]!);
}

export function nearestFrameIndex(frameTimes: number[], timestampMs: number): number {
  let best = 0;
  frameTimes.forEach((t, i) => {
    if (Math.abs(t - timestampMs) < Math.abs(frameTimes[best]! - timestampMs)) best = i;
  });
  return best;
}

const numbered = async (dir: string, prefix: string) =>
  (await readdir(dir)).filter((f) => f.startsWith(prefix)).sort().map((f) => join(dir, f));

/** Recording → frames, narration transcript, observations with timestamps, then one clarification turn. */
export async function processRecording(ctx: AppContext, job: JobRow) {
  const { asset, session } = await loadAssetForJob(ctx, job);
  if (asset.kind !== "recording") throw new PermanentJobError("Il file non è una registrazione");
  const { config: cfg } = ctx;
  const file = await ctx.storage.localPath(asset.storageKey);
  const tmp = await mkdtemp(join(tmpdir(), "backed-"));
  try {
    await setStage(ctx, job.id, "probe");
    let info;
    try {
      info = await probe(cfg, file);
    } catch (error) {
      throw new PermanentJobError(error instanceof Error ? error.message : "File non leggibile");
    }
    if (!info.hasVideo) throw new PermanentJobError("La registrazione non contiene video");
    if (info.durationSec > cfg.MAX_RECORDING_SECONDS + 5) {
      throw new PermanentJobError(`Registrazione troppo lunga (massimo ${Math.round(cfg.MAX_RECORDING_SECONDS / 60)} minuti)`);
    }
    await ctx.db.update(assets).set({ durationMs: Math.round(info.durationSec * 1000) }).where(eq(assets.id, asset.id));

    // Retried jobs start clean: derived frames and evidence are regenerated.
    const oldFrames = await ctx.db.select({ id: assets.id }).from(assets).where(eq(assets.parentAssetId, asset.id));
    for (const f of oldFrames) await ctx.db.delete(evidence).where(eq(evidence.frameAssetId, f.id));
    await ctx.db.delete(evidence).where(and(eq(evidence.assetId, asset.id), eq(evidence.kind, "transcript")));
    await ctx.db.delete(assets).where(eq(assets.parentAssetId, asset.id));
    await ctx.storage.deletePrefix(`${assetPrefix(session, asset.id)}/frames`);

    await setStage(ctx, job.id, "frames");
    const intervalSec = cfg.FRAME_INTERVAL_SECONDS;
    await extractIntervalFrames(cfg, file, tmp, intervalSec);
    const intervalFiles = await numbered(tmp, "i_");
    const sceneTimes = await extractSceneFrames(cfg, file, tmp, cfg.SCENE_THRESHOLD);
    const sceneFiles = await numbered(tmp, "s_");
    const frames = selectFrames(
      intervalFiles.map((f, i) => ({ timestampMs: Math.round(i * intervalSec * 1000), file: f, reason: "interval" as const })),
      sceneFiles.map((f, i) => ({ timestampMs: sceneTimes[i] ?? 0, file: f, reason: "change" as const })),
      cfg.MAX_FRAMES,
    );

    const frameEvidence: { id: string; timestampMs: number; base64: string }[] = [];
    for (const frame of frames) {
      const data = await readFile(frame.file);
      const id = randomUUID();
      const key = `${assetPrefix(session, asset.id)}/frames/${id}.jpg`;
      await ctx.storage.put(key, data);
      await ctx.db.insert(assets).values({
        id,
        workspaceId: session.workspaceId,
        sessionId: session.id,
        parentAssetId: asset.id,
        kind: "frame",
        name: `frame-${frame.timestampMs}.jpg`,
        mimeType: "image/jpeg",
        sizeBytes: data.length,
        expectedSize: data.length,
        status: "processed",
        storageKey: key,
      });
      const [row] = await addEvidence(ctx.db, [
        {
          workspaceId: session.workspaceId,
          skillId: session.skillId,
          sessionId: session.id,
          kind: "observation",
          label: frame.reason === "change" ? "frame:change" : "frame",
          excerpt: "",
          assetId: asset.id,
          frameAssetId: id,
          timestampMs: frame.timestampMs,
        },
      ]);
      frameEvidence.push({ id: row!.id, timestampMs: frame.timestampMs, base64: data.toString("base64") });
    }

    const transcript = await transcribeNarration(ctx, job, file, tmp, info.hasAudio, asset.id, session);
    await analyzeFrames(ctx, job, frameEvidence, transcript, session.locale);

    await setStage(ctx, job.id, "interview");
    await runTurn(ctx, session, "analysis", null);
    await ctx.db.update(assets).set({ status: "processed", processedAt: new Date() }).where(eq(assets.id, asset.id));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function transcribeNarration(
  ctx: AppContext,
  job: JobRow,
  file: string,
  tmp: string,
  hasAudio: boolean,
  assetId: string,
  session: Awaited<ReturnType<typeof loadSession>>,
) {
  const transcriber = ctx.providers.transcriber;
  if (!hasAudio || !transcriber) return [];
  await setStage(ctx, job.id, "transcription");
  const audio = join(tmp, "audio.mp3");
  await extractAudio(ctx.config, file, audio);
  const segments = await transcriber.transcribe({
    data: await readFile(audio),
    mimeType: "audio/mpeg",
    filename: "narration.mp3",
    locale: session.locale,
  });
  await addEvidence(
    ctx.db,
    segments
      .filter((s) => s.text)
      .map((s) => ({
        workspaceId: session.workspaceId,
        skillId: session.skillId,
        sessionId: session.id,
        kind: "transcript" as const,
        label: "narration",
        excerpt: s.text,
        assetId,
        timestampMs: s.startMs,
      })),
  );
  return segments.map((s) => ({ startMs: s.startMs, text: s.text }));
}

async function analyzeFrames(
  ctx: AppContext,
  job: JobRow,
  frames: { id: string; timestampMs: number; base64: string }[],
  transcript: { startMs: number; text: string }[],
  locale: "it" | "en",
) {
  if (!ctx.providers.frames.available || !frames.length) return;
  await setStage(ctx, job.id, "analysis");
  const times = frames.map((f) => f.timestampMs);
  const observations: FrameObservation[] = [];
  for (let i = 0; i < frames.length; i += ANALYSIS_BATCH) {
    const batch = frames.slice(i, i + ANALYSIS_BATCH);
    const from = batch[0]!.timestampMs;
    const to = batch.at(-1)!.timestampMs;
    observations.push(
      ...(await ctx.providers.frames.analyze({
        frames: batch.map((f) => ({ timestampMs: f.timestampMs, mimeType: "image/jpeg", base64: f.base64 })),
        transcript: transcript.filter((t) => t.startMs >= from - 5000 && t.startMs <= to + 5000),
        locale,
      })),
    );
  }
  // Observations are attached to the nearest captured frame so every claim has a visible timestamp.
  const byFrame = new Map<number, string[]>();
  for (const o of observations) {
    const index = nearestFrameIndex(times, o.timestampMs);
    byFrame.set(index, [...(byFrame.get(index) ?? []), o.text]);
  }
  for (const [index, texts] of byFrame) {
    await ctx.db.update(evidence).set({ excerpt: texts.join(" ") }).where(eq(evidence.id, frames[index]!.id));
  }
}
