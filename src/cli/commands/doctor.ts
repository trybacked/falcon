import { existsSync } from "node:fs";
import type { Command } from "commander";
import { lockHolder } from "@/infrastructure/lock";
import { runTool } from "@/modules/falcon/ffmpeg";
import { detectSystem, type CaptureSystem } from "../capture/backends";
import { systemProbe } from "../capture/recorder";
import { ExitCode } from "../errors";
import type { Host } from "../host";
import type { Shell } from "../runtime";

type Status = "ok" | "warn" | "fail";

interface Check {
  id: string;
  status: Status;
  label: string;
  detail: string;
}

export interface DoctorInput {
  online?: boolean;
}

const MIN_NODE_MAJOR = 20;

const check = (id: string, status: Status, label: string, detail: string): Check => ({ id, status, label, detail });

function checkNode(shell: Shell): Check {
  const major = Number(process.versions.node.split(".")[0]);
  return check("node", major >= MIN_NODE_MAJOR ? "ok" : "fail", "Node.js", `${process.versions.node} (${shell.t("doctor.needs", { what: `>= ${MIN_NODE_MAJOR}` })})`);
}

function checkArchive(shell: Shell): Check {
  const { paths } = shell.config;
  const holder = lockHolder(paths.lock);
  if (holder !== null) return check("archive", "warn", shell.t("doctor.archive"), shell.t("doctor.archiveBusy", { pid: holder }));
  const state = existsSync(paths.database) ? shell.t("doctor.archiveReady") : shell.t("doctor.archiveMissing");
  return check("archive", existsSync(paths.database) ? "ok" : "warn", shell.t("doctor.archive"), `${paths.root} — ${state}`);
}

function checkGateway(shell: Shell): Check[] {
  const { config, t } = shell;
  return [
    check("gatewayKey", config.AI_GATEWAY_API_KEY ? "ok" : "fail", "AI Gateway", config.AI_GATEWAY_API_KEY ? `${config.AI_MODEL} @ ${config.AI_GATEWAY_BASE_URL}` : t("gateway.missingKey")),
    check("consent", config.EXTERNAL_PROCESSING_APPROVED ? "ok" : "warn", t("doctor.consent"), config.EXTERNAL_PROCESSING_APPROVED ? t("doctor.consentYes") : t("gateway.notApproved")),
  ];
}

async function checkOnline(shell: Shell): Promise<Check> {
  const { config, t } = shell;
  if (!config.AI_GATEWAY_API_KEY) return check("online", "warn", t("doctor.online"), t("doctor.onlineSkipped"));
  try {
    const response = await fetch(`${config.AI_GATEWAY_BASE_URL.replace(/\/$/, "")}/models`, {
      headers: { authorization: `Bearer ${config.AI_GATEWAY_API_KEY}` },
      signal: AbortSignal.timeout(10_000),
    });
    return check("online", response.ok ? "ok" : "fail", t("doctor.online"), `HTTP ${response.status}`);
  } catch (error) {
    return check("online", "fail", t("doctor.online"), error instanceof Error ? error.message : String(error));
  }
}

async function firstLine(bin: string, args: string[]): Promise<string | null> {
  const result = await runTool(bin, args, 15_000).catch(() => null);
  return result?.code === 0 ? (result.stdout.split(/\r?\n/)[0] ?? "") : null;
}

async function checkMedia(shell: Shell): Promise<Check[]> {
  const { config, t } = shell;
  const [ffmpeg, ffprobe] = await Promise.all([firstLine(config.FFMPEG_PATH, ["-version"]), firstLine(config.FFPROBE_PATH, ["-version"])]);
  const missing = (tool: string) => t("doctor.missingTool", { tool });
  return [
    check("ffmpeg", ffmpeg ? "ok" : "warn", "FFmpeg", ffmpeg ?? missing(config.FFMPEG_PATH)),
    check("ffprobe", ffprobe ? "ok" : "warn", "FFprobe", ffprobe ?? missing(config.FFPROBE_PATH)),
  ];
}

/** What each screen-capture backend needs from FFmpeg or the system. */
async function captureRequirement(shell: Shell, system: CaptureSystem): Promise<{ ok: boolean; detail: string }> {
  const { config, t } = shell;
  switch (system) {
    case "windows":
    case "macos":
    case "linux-x11": {
      const device = { windows: "gdigrab", macos: "avfoundation", "linux-x11": "x11grab" }[system];
      const devices = await systemProbe.output(config.FFMPEG_PATH, ["-hide_banner", "-devices"]);
      const encoders = await systemProbe.output(config.FFMPEG_PATH, ["-hide_banner", "-encoders"]);
      const ok = devices.includes(device) && encoders.includes("libx264");
      return { ok, detail: ok ? `${system}: ${device} + libx264` : t("doctor.captureMissing", { device }) };
    }
    case "linux-wayland": {
      const ok = await systemProbe.hasTool("wf-recorder");
      return { ok, detail: ok ? "wayland: wf-recorder" : t("capture.needWfRecorder") };
    }
    default: {
      const unreachable: never = system;
      return unreachable;
    }
  }
}

async function checkCapture(shell: Shell): Promise<Check> {
  const label = shell.t("doctor.capture");
  try {
    const system = detectSystem(process.platform, shell.environment.env, shell.t);
    const requirement = await captureRequirement(shell, system);
    return check("capture", requirement.ok ? "ok" : "warn", label, requirement.detail);
  } catch (error) {
    return check("capture", "warn", label, error instanceof Error ? error.message : String(error));
  }
}

/** Returns true when every required check passed. */
export async function runDoctor(shell: Shell, input: DoctorInput): Promise<boolean> {
  const { out, t } = shell;
  const checks = [checkNode(shell), checkArchive(shell), ...checkGateway(shell), ...(await checkMedia(shell)), await checkCapture(shell)];
  if (input.online) checks.push(await checkOnline(shell));
  const failed = checks.some((c) => c.status === "fail");
  out.result({ ok: !failed, checks }, () => {
    const mark: Record<Status, string> = { ok: out.style.green("✔"), warn: out.style.yellow("!"), fail: out.style.red("✖") };
    for (const c of checks) out.line(`${mark[c.status]} ${c.label.padEnd(18)} ${c.detail}`);
    out.line();
    out.line(failed ? t("doctor.failed") : t("doctor.allGood"));
  });
  return !failed;
}

export function registerDoctor(program: Command, host: Host) {
  program
    .command("doctor")
    .description(host.t("cmd.doctor"))
    .option("--online", host.t("opt.online"))
    .action(
      host.shell<[], DoctorInput>(async (shell, _args, options) => {
        return (await runDoctor(shell, options)) ? ExitCode.ok : ExitCode.setup;
      }),
    );
}
