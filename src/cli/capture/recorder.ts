import { spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { runTool } from "@/modules/falcon/ffmpeg";
import { AppError } from "@/shared/errors";
import type { Workspace } from "../runtime";
import { detectSystem, planCapture, type CapturePlan, type CaptureProbe } from "./backends";

export interface RecordOptions {
  seconds?: number;
  microphone?: string | true;
}

export interface RecordingResult {
  file: string;
  durationSec: number;
}

const FRAMERATE = 10;
const STARTUP_GRACE_MS = 1500;
const STOP_TIMEOUT_MS = 15_000;

/** Runs the real tools; a missing tool yields empty output instead of throwing. */
export const systemProbe: CaptureProbe = {
  async output(bin, args) {
    const result = await runTool(bin, args, 30_000).catch(() => null);
    return result ? `${result.stdout}\n${result.stderr}` : "";
  },
  async hasTool(bin) {
    const result = await runTool(bin, ["--version"], 10_000).catch(() => null);
    return result?.code === 0;
  },
};

const clock = (seconds: number) => `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

/** Resolves when the tool has exited, or rejects if it fails during start-up. */
function launch(plan: CapturePlan, ws: Workspace) {
  const child = spawn(plan.bin, plan.args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  child.stdin.on("error", () => undefined);
  child.stderr.on("data", (data) => (stderr = (stderr + data).slice(-4000)));
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", (error) => reject(new AppError("provider_unavailable", ws.t("capture.spawnFailed", { tool: plan.bin, error: error.message }))));
    child.once("close", resolve);
  });
  return { child, exited, stderrTail: () => stderr.trim() };
}

async function stopGracefully(plan: CapturePlan, child: ReturnType<typeof launch>["child"], exited: Promise<number | null>) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  switch (plan.stop) {
    case "stdin-q":
      child.stdin.write("q");
      child.stdin.end();
      break;
    case "sigint":
      child.kill("SIGINT");
      break;
    default: {
      const unreachable: never = plan.stop;
      return unreachable;
    }
  }
  const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
  await exited.finally(() => clearTimeout(timer));
}

/**
 * Records the whole screen to `<archive>/recordings`. Stops on Enter (interactive), Ctrl+C, or when
 * the time limit is reached. The result is a Matroska file the normal import pipeline understands.
 */
export async function recordScreen(ws: Workspace, options: RecordOptions, probe: CaptureProbe = systemProbe): Promise<RecordingResult> {
  const { config, environment, out, prompt, t } = ws;
  const system = detectSystem(process.platform, environment.env, t);
  const maxSeconds = Math.min(options.seconds ?? config.MAX_RECORDING_SECONDS, config.MAX_RECORDING_SECONDS);
  await mkdir(config.paths.recordings, { recursive: true });
  const output = join(config.paths.recordings, `${new Date().toISOString().replace(/[:.]/g, "-")}.mkv`);
  const plan = await planCapture(system, config.FFMPEG_PATH, { output, maxSeconds, microphone: options.microphone, framerate: FRAMERATE }, probe, environment.env, t);

  const { child, exited, stderrTail } = launch(plan, ws);
  const early = await Promise.race([exited, new Promise<"running">((resolve) => setTimeout(() => resolve("running"), STARTUP_GRACE_MS))]);
  if (early !== "running") throw new AppError("provider_unavailable", t("capture.startFailed", { error: stderrTail() || `exit ${early}` }));

  out.note(t("record.started", { max: clock(maxSeconds) }));
  const startedAt = Date.now();
  const abort = new AbortController();
  const stopRequested = new Promise<void>((resolve) => {
    const unregister = prompt.onInterrupt(resolve);
    void exited.finally(unregister);
    if (prompt.interactive) {
      prompt
        .ask(t("record.pressEnter"), { signal: abort.signal })
        .then(() => resolve(), () => undefined);
    }
  });
  const ticker = process.stderr.isTTY
    ? setInterval(() => process.stderr.write(`\r${out.style.red("●")} REC ${clock(Math.round((Date.now() - startedAt) / 1000))}  `), 1000)
    : null;
  // The tool enforces the limit itself when it can; Wayland recorders need our own timer.
  const limit = plan.limitsDuration ? null : setTimeout(() => void stopGracefully(plan, child, exited), maxSeconds * 1000);
  await Promise.race([stopRequested, exited]);
  abort.abort();
  if (ticker) {
    clearInterval(ticker);
    process.stderr.write("\r");
  }
  if (limit) clearTimeout(limit);
  await stopGracefully(plan, child, exited);

  const size = await stat(output).then((s) => s.size, () => 0);
  if (size === 0) throw new AppError("internal", t("capture.noOutput", { error: stderrTail() }));
  return { file: output, durationSec: Math.round((Date.now() - startedAt) / 1000) };
}
