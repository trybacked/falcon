import { AppError } from "@/shared/errors";
import type { Translate } from "../i18n";
import { parseAvFoundation, parseDirectShowAudio, parseX11Size } from "./devices";

export type CaptureSystem = "windows" | "macos" | "linux-x11" | "linux-wayland";

export interface CaptureRequest {
  output: string;
  maxSeconds: number;
  /** `true` = default microphone, a string = a specific device, undefined = no audio. */
  microphone?: string | true;
  framerate: number;
}

export interface CapturePlan {
  system: CaptureSystem;
  bin: string;
  args: string[];
  /** FFmpeg stops cleanly on "q" over stdin; wf-recorder on SIGINT. */
  stop: "stdin-q" | "sigint";
  /** Whether the tool enforces `maxSeconds` itself (otherwise the recorder's timer does). */
  limitsDuration: boolean;
}

/** Side effects the planner needs, injectable for tests. */
export interface CaptureProbe {
  /** stdout + stderr of a tool; empty string when it is not installed. */
  output(bin: string, args: string[]): Promise<string>;
  hasTool(bin: string): Promise<boolean>;
}

const setup = (message: string) => new AppError("provider_unavailable", message);

export function detectSystem(platform: NodeJS.Platform, env: Record<string, string | undefined>, t: Translate): CaptureSystem {
  switch (platform) {
    case "win32":
      return "windows";
    case "darwin":
      return "macos";
    case "linux":
      if (env.XDG_SESSION_TYPE === "wayland" || env.WAYLAND_DISPLAY) return "linux-wayland";
      if (env.DISPLAY) return "linux-x11";
      throw setup(t("capture.noDesktop"));
    default:
      throw setup(t("capture.unsupportedPlatform", { platform }));
  }
}

/** Encoding shared by every FFmpeg-based backend: small, seekable even if interrupted (Matroska). */
function encodingArgs(request: CaptureRequest, withAudio: boolean): string[] {
  return [
    "-vf",
    "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "28",
    "-pix_fmt",
    "yuv420p",
    ...(withAudio ? ["-c:a", "aac"] : []),
    "-t",
    String(request.maxSeconds),
    request.output,
  ];
}

const ffmpegPlan = (system: CaptureSystem, bin: string, inputs: string[], request: CaptureRequest, withAudio: boolean): CapturePlan => ({
  system,
  bin,
  args: ["-y", "-hide_banner", "-loglevel", "error", ...inputs, ...encodingArgs(request, withAudio)],
  stop: "stdin-q",
  limitsDuration: true,
});

async function planWindows(ffmpeg: string, request: CaptureRequest, probe: CaptureProbe, t: Translate): Promise<CapturePlan> {
  const inputs = ["-f", "gdigrab", "-framerate", String(request.framerate), "-i", "desktop"];
  if (!request.microphone) return ffmpegPlan("windows", ffmpeg, inputs, request, false);
  const listing = await probe.output(ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"]);
  const microphone = request.microphone === true ? parseDirectShowAudio(listing)[0] : request.microphone;
  if (!microphone) throw setup(t("capture.noMicrophone"));
  return ffmpegPlan("windows", ffmpeg, [...inputs, "-f", "dshow", "-i", `audio=${microphone}`], request, true);
}

async function planMacos(ffmpeg: string, request: CaptureRequest, probe: CaptureProbe, t: Translate): Promise<CapturePlan> {
  const devices = parseAvFoundation(await probe.output(ffmpeg, ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""]));
  const screen = devices.screens[0];
  if (!screen) throw setup(t("capture.macPermission"));
  let audio = "none";
  if (request.microphone) {
    const microphone =
      request.microphone === true
        ? devices.microphones[0]
        : devices.microphones.find((m) => m.name === request.microphone || String(m.index) === request.microphone);
    if (!microphone) throw setup(t("capture.noMicrophone"));
    audio = String(microphone.index);
  }
  const inputs = ["-f", "avfoundation", "-framerate", String(request.framerate), "-capture_cursor", "1", "-i", `${screen.index}:${audio}`];
  return ffmpegPlan("macos", ffmpeg, inputs, request, audio !== "none");
}

async function planX11(ffmpeg: string, request: CaptureRequest, probe: CaptureProbe, display: string, t: Translate): Promise<CapturePlan> {
  const size = parseX11Size(await probe.output("xdpyinfo", []));
  if (!size) throw setup(t("capture.needXdpyinfo"));
  const inputs = ["-f", "x11grab", "-framerate", String(request.framerate), "-video_size", size, "-draw_mouse", "1", "-i", display];
  const microphone = request.microphone === true ? "default" : request.microphone;
  if (microphone) inputs.push("-f", "pulse", "-i", microphone);
  return ffmpegPlan("linux-x11", ffmpeg, inputs, request, Boolean(microphone));
}

async function planWayland(request: CaptureRequest, probe: CaptureProbe, t: Translate): Promise<CapturePlan> {
  if (!(await probe.hasTool("wf-recorder"))) {
    throw setup(t("capture.needWfRecorder"));
  }
  const microphone = request.microphone === true ? ["--audio"] : request.microphone ? [`--audio=${request.microphone}`] : [];
  return {
    system: "linux-wayland",
    bin: "wf-recorder",
    args: ["-f", request.output, "-c", "libx264", "-x", "yuv420p", "-r", String(request.framerate), ...microphone],
    stop: "sigint",
    limitsDuration: false,
  };
}

export function planCapture(
  system: CaptureSystem,
  ffmpeg: string,
  request: CaptureRequest,
  probe: CaptureProbe,
  env: Record<string, string | undefined>,
  t: Translate,
): Promise<CapturePlan> {
  switch (system) {
    case "windows":
      return planWindows(ffmpeg, request, probe, t);
    case "macos":
      return planMacos(ffmpeg, request, probe, t);
    case "linux-x11":
      return planX11(ffmpeg, request, probe, env.DISPLAY ?? ":0", t);
    case "linux-wayland":
      return planWayland(request, probe, t);
    default: {
      const unreachable: never = system;
      return unreachable;
    }
  }
}
