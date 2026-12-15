import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectSystem, planCapture, type CaptureProbe, type CaptureRequest } from "@/cli/capture/backends";
import { parseAvFoundation, parseDirectShowAudio, parseX11Size } from "@/cli/capture/devices";
import { parseEnv, readEnvFile, writeEnvFile } from "@/cli/envFile";
import { createTranslator } from "@/cli/i18n";
import { acquireLock, ArchiveLockedError } from "@/infrastructure/lock";

const t = createTranslator("en");
const request: CaptureRequest = { output: "out.mkv", maxSeconds: 60, framerate: 15 };

const probe = (outputs: Record<string, string> = {}, tools: string[] = []): CaptureProbe => ({
  output: async (bin) => outputs[bin] ?? "",
  hasTool: async (bin) => tools.includes(bin),
});

describe("device listings", () => {
  it("reads AvFoundation screens and microphones", () => {
    const listing = [
      "[AVFoundation indev @ 0x1] AVFoundation video devices:",
      "[AVFoundation indev @ 0x1] [0] FaceTime HD Camera",
      "[AVFoundation indev @ 0x1] [1] Capture screen 0",
      "[AVFoundation indev @ 0x1] AVFoundation audio devices:",
      "[AVFoundation indev @ 0x1] [0] MacBook Microphone",
    ].join("\n");
    expect(parseAvFoundation(listing)).toEqual({
      screens: [{ index: 1, name: "Capture screen 0" }],
      microphones: [{ index: 0, name: "MacBook Microphone" }],
    });
  });

  it("reads DirectShow audio devices, tagged or grouped", () => {
    expect(parseDirectShowAudio('[dshow @ 1] "Microphone (USB)" (audio)\n[dshow @ 1]   Alternative name "@device_cm"')).toEqual(["Microphone (USB)"]);
    expect(parseDirectShowAudio('DirectShow video devices\n "Cam"\nDirectShow audio devices\n "Mic"\n  Alternative name "x"')).toEqual(["Mic"]);
  });

  it("reads the X11 screen size", () => {
    expect(parseX11Size("  dimensions:    1920x1080 pixels (508x285 millimeters)")).toBe("1920x1080");
    expect(parseX11Size("nothing")).toBeNull();
  });
});

describe("capture planning", () => {
  it("detects the desktop system", () => {
    expect(detectSystem("win32", {}, t)).toBe("windows");
    expect(detectSystem("darwin", {}, t)).toBe("macos");
    expect(detectSystem("linux", { DISPLAY: ":0" }, t)).toBe("linux-x11");
    expect(detectSystem("linux", { XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" }, t)).toBe("linux-wayland");
    expect(() => detectSystem("linux", {}, t)).toThrow();
    expect(() => detectSystem("freebsd", {}, t)).toThrow();
  });

  it("records the Windows desktop with the first microphone", async () => {
    const plan = await planCapture("windows", "ffmpeg", { ...request, microphone: true }, probe({ ffmpeg: '"Mic" (audio)' }), {}, t);
    expect(plan.args).toEqual(expect.arrayContaining(["gdigrab", "audio=Mic", "aac"]));
    expect(plan).toMatchObject({ stop: "stdin-q", limitsDuration: true });
  });

  it("records the macOS screen without audio by default", async () => {
    const listing = "AVFoundation video devices:\n[2] Capture screen 0\nAVFoundation audio devices:\n[0] Mic";
    const plan = await planCapture("macos", "ffmpeg", request, probe({ ffmpeg: listing }), {}, t);
    expect(plan.args).toContain("2:none");
    expect(plan.args).not.toContain("aac");
  });

  it("needs a screen on macOS and xdpyinfo on X11", async () => {
    await expect(planCapture("macos", "ffmpeg", request, probe(), {}, t)).rejects.toThrow();
    await expect(planCapture("linux-x11", "ffmpeg", request, probe(), { DISPLAY: ":0" }, t)).rejects.toThrow();
  });

  it("uses x11grab with the display size and pulse audio", async () => {
    const plan = await planCapture("linux-x11", "ffmpeg", { ...request, microphone: true }, probe({ xdpyinfo: "dimensions: 800x600 pixels" }), { DISPLAY: ":1" }, t);
    expect(plan.args).toEqual(expect.arrayContaining(["x11grab", "800x600", ":1", "pulse", "default"]));
  });

  it("uses wf-recorder on Wayland and stops it with SIGINT", async () => {
    await expect(planCapture("linux-wayland", "ffmpeg", request, probe(), {}, t)).rejects.toThrow();
    const plan = await planCapture("linux-wayland", "ffmpeg", request, probe({}, ["wf-recorder"]), {}, t);
    expect(plan).toMatchObject({ bin: "wf-recorder", stop: "sigint", limitsDuration: false });
  });
});

describe("env file and lock", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "falcon unit "));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("parses comments, quotes and blanks", () => {
    expect(parseEnv('# c\n\nA=1\nB="two words"\nC=\'x\'\nbad')).toEqual({ A: "1", B: "two words", C: "x" });
  });

  it("merges updates, keeps other keys and stays private", () => {
    const path = join(dir, "config.env");
    writeEnvFile(path, { A: "1", B: "2" });
    writeEnvFile(path, { B: "3" });
    expect(readEnvFile(path)).toEqual({ A: "1", B: "3" });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("refuses a live owner, ignores stale pids and releases once", () => {
    const path = join(dir, "falcon.lock");
    const release = acquireLock(path);
    release();
    release();
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345 }));
    acquireLock(path)();
    writeFileSync(path, JSON.stringify({ pid: process.ppid }));
    expect(() => acquireLock(path)).toThrow(ArchiveLockedError);
  });
});
