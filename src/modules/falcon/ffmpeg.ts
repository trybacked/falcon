import { spawn } from "node:child_process";
import type { AppConfig } from "@/infrastructure/config";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const MAX_CAPTURE = 4 * 1024 * 1024;

/** Runs a media tool as a child process without a shell, with a hard timeout and bounded output. */
export function runTool(bin: string, args: string[], timeoutMs = 5 * 60_000): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => (stdout = (stdout + d).slice(-MAX_CAPTURE)));
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-MAX_CAPTURE)));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`Impossibile eseguire ${bin}: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export interface ProbeResult {
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
}

export async function probe(cfg: AppConfig, file: string): Promise<ProbeResult> {
  const r = await runTool(cfg.FFPROBE_PATH, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], 60_000);
  if (r.code !== 0) throw new Error("File multimediale non leggibile");
  const info = JSON.parse(r.stdout) as { format?: { duration?: string }; streams?: { codec_type?: string; duration?: string }[] };
  const streams = info.streams ?? [];
  const fromStreams = Math.max(0, ...streams.map((s) => Number(s.duration) || 0));
  const duration = Number(info.format?.duration);
  return {
    durationSec: Number.isFinite(duration) && duration > 0 ? duration : fromStreams,
    hasVideo: streams.some((s) => s.codec_type === "video"),
    hasAudio: streams.some((s) => s.codec_type === "audio"),
  };
}

/** JPEG needs full-range pixels; recent FFmpeg builds refuse limited-range YUV (what screen recorders produce). */
const SCALE = "scale='min(1280,iw)':-2,format=yuvj420p";

/** Frames at a fixed interval. File i is at (i-1)*interval seconds. */
export async function extractIntervalFrames(cfg: AppConfig, file: string, dir: string, intervalSec: number) {
  const r = await runTool(cfg.FFMPEG_PATH, ["-v", "error", "-y", "-i", file, "-vf", `fps=1/${intervalSec},${SCALE}`, "-q:v", "4", `${dir}/i_%04d.jpg`]);
  if (r.code !== 0) throw new Error(`Estrazione fotogrammi non riuscita: ${r.stderr.slice(-300)}`);
}

/** Frames where the picture changes noticeably; timestamps are parsed from ffmpeg's showinfo. */
export async function extractSceneFrames(cfg: AppConfig, file: string, dir: string, threshold: number): Promise<number[]> {
  const r = await runTool(cfg.FFMPEG_PATH, [
    "-v", "info", "-y", "-i", file,
    "-vf", `select='gt(scene,${threshold})',showinfo,${SCALE}`,
    "-an", "-fps_mode", "vfr", "-q:v", "4", `${dir}/s_%04d.jpg`,
  ]);
  // A static recording has no scene changes: ffmpeg then writes nothing and exits with an error.
  if (r.code !== 0 && /Nothing was written/.test(r.stderr)) return [];
  if (r.code !== 0) throw new Error(`Rilevamento cambi di scena non riuscito: ${r.stderr.slice(-300)}`);
  return [...r.stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Math.round(Number(m[1]) * 1000));
}

export async function extractAudio(cfg: AppConfig, file: string, out: string) {
  const r = await runTool(cfg.FFMPEG_PATH, ["-v", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", out]);
  if (r.code !== 0) throw new Error(`Estrazione audio non riuscita: ${r.stderr.slice(-300)}`);
}
