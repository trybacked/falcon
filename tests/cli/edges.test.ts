import { spawn, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandbox, scriptedPrompter, startGateway, type CliSandbox, type Gateway } from "./harness";

const ffmpegAvailable = spawnSync("ffmpeg", ["-version"]).status === 0;

describe("falcon: without a Gateway key", () => {
  let cli: CliSandbox;
  beforeAll(async () => {
    cli = await createSandbox();
  });
  afterAll(() => cli.dispose());

  it("help and version work", async () => {
    const help = await cli.run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("teach");
    expect((await cli.run(["--version"])).code).toBe(0);
  });

  it("doctor reports the missing key (exit 3) as JSON", async () => {
    const result = await cli.run(["doctor", "--json"]);
    expect(result.code).toBe(3);
    const { checks } = result.json<{ checks: { id: string; status: string }[] }>();
    expect(checks.find((c) => c.id === "gatewayKey")?.status).toBe("fail");
  });

  it("init works and warns", async () => {
    const result = await cli.run(["init"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("AI_GATEWAY_API_KEY");
  });

  it("every AI command refuses to start, with exit 3, and creates nothing", async () => {
    for (const args of [["teach", "Insegnare qualcosa"], ["import", "x.txt"], ["resume"], ["test"], ["run"]]) {
      const result = await cli.run(args);
      expect(result.code, args.join(" ")).toBe(3);
      expect(result.stderr).toContain("AI_GATEWAY_API_KEY");
    }
    expect((await cli.run(["sessions", "--json"])).json<unknown[]>()).toHaveLength(0);
  });

  it("an archive that was never initialized says so", async () => {
    const fresh = await createSandbox();
    const result = await fresh.run(["skills"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("falcon init");
    await fresh.dispose();
  });
});

describe("falcon: errors and exit codes", () => {
  let gateway: Gateway;
  let cli: CliSandbox;
  beforeAll(async () => {
    gateway = await startGateway();
    cli = await createSandbox(gateway);
    await cli.run(["init"]);
  });
  afterAll(async () => {
    await cli.dispose();
    await gateway.close();
  });

  it("unknown ids exit 4 and errors are structured with --json", async () => {
    const result = await cli.run(["review", "deadbeef", "--json"]);
    expect(result.code).toBe(4);
    expect(result.json<{ error: { code: string; exitCode: number } }>().error).toMatchObject({ code: "not_found", exitCode: 4 });
  });

  it("bad flags exit 2", async () => {
    expect((await cli.run(["no-such-command"])).code).toBe(2);
    expect((await cli.run(["review", "--format", "xml"])).code).toBe(2);
    expect((await cli.run(["teach", "x"])).code).toBe(2); // goal too short
  });

  it("a prompt is never opened without a terminal", async () => {
    const result = await cli.run(["teach"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("A value is missing");
  });

  it("reads the goal from stdin when asked", async () => {
    const result = await cli.run(["teach", "-", "--json"], { stdin: "Gestire un reso cliente" });
    expect(result.code).toBe(0);
  });

  it("the language follows --lang", async () => {
    expect((await cli.run(["skills", "--lang", "it"])).stdout).toContain("Stato");
    expect((await cli.run(["skills", "--lang", "en", "--all"])).code).toBe(0);
    expect((await cli.run(["skills", "--lang", "fr"])).code).toBe(2);
  });
});

describe("falcon: archive lock", () => {
  let cli: CliSandbox;
  beforeAll(async () => {
    cli = await createSandbox();
    await cli.run(["init"]);
  });
  afterAll(() => cli.dispose());

  it("refuses a second live process (exit 6) but ignores a stale lock", async () => {
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    await writeFile(join(cli.home, "falcon.lock"), JSON.stringify({ pid: other.pid }));
    const busy = await cli.run(["skills"]);
    expect(busy.code).toBe(6);
    expect(busy.stderr).toContain(String(other.pid));

    other.kill();
    await new Promise((resolve) => other.once("close", resolve));
    expect((await cli.run(["skills"])).code).toBe(0);
  });
});

describe("falcon: files, interruptions and conversation", () => {
  let gateway: Gateway;
  let cli: CliSandbox;
  beforeAll(async () => {
    gateway = await startGateway();
    cli = await createSandbox(gateway);
    await cli.run(["init"]);
    await mkdir(join(cli.dir, "files with spaces"));
    await writeFile(join(cli.dir, "files with spaces", "procedura.txt"), "Controllo la data di risposta prima di sollecitare il cliente.");
  });
  afterAll(async () => {
    await cli.dispose();
    await gateway.close();
  });

  it("rejects unsupported and missing files before touching the archive", async () => {
    await writeFile(join(cli.dir, "virus.exe"), "x");
    expect((await cli.run(["import", "virus.exe"])).code).toBe(2);
    expect((await cli.run(["import", "missing.txt"])).code).toBe(4);
    expect((await cli.run(["sessions", "--json"])).json<unknown[]>()).toHaveLength(0);
  });

  it("an import that fails keeps its work and `resume` finishes it", async () => {
    gateway.failing = true;
    const failed = await cli.run(["import", join("files with spaces", "procedura.txt"), "--goal", "Follow-up proposte", "--json"]);
    expect(failed.code).toBe(1);
    const { sessionId, jobs } = failed.json<{ sessionId: string; jobs: { status: string }[] }>();
    expect(jobs[0]?.status).toBe("failed");

    gateway.failing = false;
    const resumed = await cli.run(["resume", sessionId, "--json"]);
    expect(resumed.code).toBe(0);
    expect(resumed.json<{ jobs: { status: string }[]; replies: string[] }>()).toMatchObject({ jobs: [{ status: "succeeded" }] });

    const view = (await cli.run(["sessions", "show", sessionId, "--json"])).json<{ messages: { role: string }[]; jobs: { status: string }[] }>();
    expect(view.jobs.every((j) => j.status === "succeeded")).toBe(true);
    expect(view.messages.some((m) => m.role === "assistant")).toBe(true);
  });

  it("talks interactively until /done and shows the draft on request", async () => {
    const prompter = scriptedPrompter(["Prima risposta", "/draft", "/done"]);
    const result = await cli.run(["teach", "Gestire i resi dei clienti"], { prompter });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Domanda di prova");
    expect(result.stdout).toContain("Steps");
  });

  it("the guided flow initializes once, then offers the menu", async () => {
    const fresh = await createSandbox(gateway);
    const prompter = scriptedPrompter([], ["en", "quit"]);
    const result = await fresh.run([], { prompter });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Archive ready");
    expect((await fresh.run(["workspace", "--json"])).json<unknown[]>()).toHaveLength(1);
    await fresh.dispose();
  });

  it("record needs consent when it cannot ask", async () => {
    const result = await cli.run(["record"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--yes");
  });

  it.runIf(ffmpegAvailable)("imports a real video through FFmpeg and the Gateway", async () => {
    const video = join(cli.dir, "demo.mp4");
    const made = spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10", "-pix_fmt", "yuv420p", video]);
    expect(made.status).toBe(0);
    const result = await cli.run(["import", video, "--goal", "Mostro il flusso", "--json"], { env: { FFMPEG_PATH: "ffmpeg", FFPROBE_PATH: "ffprobe" } });
    expect(result.code, result.stderr).toBe(0);
    expect(result.json<{ jobs: { type: string; status: string }[] }>().jobs).toEqual([{ type: "process_recording", status: "succeeded" }]);
  });
});

describe("falcon: moving an existing archive", () => {
  it("--legacy copies the old data without touching the original", async () => {
    const gateway = await startGateway();
    const old = await createSandbox(gateway);
    await old.run(["init"]);
    await old.run(["teach", "Preparare un follow-up", "--json"]);

    const fresh = await createSandbox(gateway);
    const result = await fresh.run(["init", "--legacy", old.home, "--json"]);
    expect(result.code).toBe(0);
    expect((await fresh.run(["skills", "--json"])).json<unknown[]>()).toHaveLength(1);
    expect((await old.run(["skills", "--json"])).json<unknown[]>()).toHaveLength(1);

    expect((await fresh.run(["init", "--legacy", join(fresh.dir, "nothing")])).code).toBe(2);
    await Promise.all([old.dispose(), fresh.dispose(), gateway.close()]);
  });
});
