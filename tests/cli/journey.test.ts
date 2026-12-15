import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSandbox, startGateway, type CliSandbox, type Gateway } from "./harness";

interface Teach {
  sessionId: string;
  skillId: string;
  replies: string[];
}

describe("falcon: from teaching to export", () => {
  let gateway: Gateway;
  let cli: CliSandbox;
  let teach: Teach;

  beforeAll(async () => {
    gateway = await startGateway();
    cli = await createSandbox(gateway);
  });

  afterAll(async () => {
    await cli.dispose();
    await gateway.close();
  });

  it("init prepares the archive and keeps the key out of the output", async () => {
    const result = await cli.run(["init", "--json", "--approve-external", "--name", "Tester"]);
    expect(result.code).toBe(0);
    expect(result.json<{ gatewayKey: boolean; externalProcessingApproved: boolean }>()).toMatchObject({ gatewayKey: true, externalProcessingApproved: true });
    expect(result.stdout).not.toContain("test-key");
    expect(existsSync(join(cli.home, "pgdata"))).toBe(true);
  });

  it("init is idempotent", async () => {
    expect((await cli.run(["init", "--json"])).code).toBe(0);
    const workspaces = await cli.run(["workspace", "--json"]);
    expect(workspaces.json<unknown[]>()).toHaveLength(1);
  });

  it("teach starts a session and the Gateway answers", async () => {
    const result = await cli.run(["teach", "Preparare un follow-up su una proposta", "--json"]);
    expect(result.code).toBe(0);
    teach = result.json<Teach>();
    expect(teach.replies[0]).toContain("Domanda di prova");
    expect(gateway.requests.length).toBeGreaterThan(0);
  });

  it("the library lists the new draft", async () => {
    const rows = (await cli.run(["skills", "--json"])).json<{ id: string; status: string }[]>();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: teach.skillId, status: "draft" });
  });

  it("resume answers a message and accepts an id prefix", async () => {
    const result = await cli.run(["resume", teach.sessionId.slice(0, 8), "-m", "Aspetto sempre la data concordata", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json<{ replies: string[] }>().replies).toHaveLength(1);
  });

  it("review renders readable, markdown and JSON", async () => {
    const id = teach.skillId.slice(0, 8);
    expect((await cli.run(["review", id])).stdout).toContain("Steps");
    expect((await cli.run(["review", id, "--format", "markdown"])).stdout).toContain("follow-up");
    expect(JSON.parse((await cli.run(["review", id, "--format", "json"])).stdout)).toHaveProperty("content");
  });

  it("export refuses an unpublished skill", async () => {
    const result = await cli.run(["export", teach.skillId, "--format", "md"]);
    expect(result.code).toBe(5);
  });

  it("publish needs an explicit approval", async () => {
    expect((await cli.run(["publish", teach.skillId])).code).toBe(2);
    const approved = await cli.run(["publish", teach.skillId, "--yes", "--note", "prima versione", "--json"]);
    expect(approved.json()).toMatchObject({ version: 1, created: true });
    expect((await cli.run(["publish", teach.skillId, "--yes", "--json"])).json()).toMatchObject({ version: 1, created: false });
  });

  it("export writes SKILL.md, JSON and a ZIP", async () => {
    const md = await cli.run(["export", teach.skillId, "--format", "md"]);
    expect(md.code).toBe(0);
    expect(md.stdout).toContain("Preparare un follow-up");

    const zip = await cli.run(["export", teach.skillId, "-o", join(cli.dir, "out"), "--json"]);
    const { path } = zip.json<{ path: string }>();
    expect(path.endsWith(".zip")).toBe(true);
    expect((await readFile(path)).subarray(0, 2).toString()).toBe("PK");
    expect(await readdir(join(cli.dir, "out"))).toHaveLength(1);
  });

  it("run applies the published version deterministically", async () => {
    const result = await cli.run(["run", teach.skillId, "-i", "agreed_response_date=2026-12-20", "-i", "proposal_sent_at=2026-12-01", "--as-of", "2026-12-14", "--json"]);
    expect(result.json()).toMatchObject({ decision: "WAIT", deterministic: true });
  });

  it("test --fixtures stores passing tests", async () => {
    const result = await cli.run(["test", teach.skillId, "--fixtures", "--json"]);
    expect(result.code).toBe(0);
    const rows = result.json<{ outcome: string }[]>();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.outcome === "pass")).toBe(true);
  });

  it("judge with a correction opens a correction session", async () => {
    const created = await cli.run(["test", teach.skillId, "-c", "Cliente silenzioso", "-i", "proposal_sent_at=2026-12-01", "--json"]);
    const [test] = created.json<{ id: string }[]>();
    const judged = await cli.run(["judge", test!.id.slice(0, 8), "fail", "-c", "Doveva attendere", "--json"]);
    expect(judged.json<{ correctionSessionId: string | null }>().correctionSessionId).toBeTruthy();
    expect((await cli.run(["judge", test!.id, "maybe"])).code).toBe(2);
  });

  it("history shows the published version", async () => {
    const history = (await cli.run(["history", teach.skillId, "--json"])).json<{ versions: unknown[]; revisions: unknown[] }>();
    expect(history.versions).toHaveLength(1);
    expect(history.revisions.length).toBeGreaterThan(0);
  });

  it("archive hides a skill and restore brings it back", async () => {
    await cli.run(["skills", "archive", teach.skillId]);
    expect((await cli.run(["skills", "--json"])).json<unknown[]>()).toHaveLength(0);
    expect((await cli.run(["skills", "--all", "--json"])).json<unknown[]>()).toHaveLength(1);
    await cli.run(["skills", "restore", teach.skillId]);
    expect((await cli.run(["skills", "--json"])).json<unknown[]>()).toHaveLength(1);
  });

  it("sessions can be shown and need --yes to be deleted", async () => {
    expect((await cli.run(["sessions", "show", teach.sessionId, "--json"])).json<{ messages: unknown[] }>().messages.length).toBeGreaterThan(1);
    expect((await cli.run(["sessions", "delete", teach.sessionId])).code).toBe(2);
    expect((await cli.run(["sessions", "delete", teach.sessionId, "--yes"])).code).toBe(0);
  });

  it("workspaces are separate libraries", async () => {
    await cli.run(["workspace", "create", "Cliente B"]);
    expect((await cli.run(["skills", "--json"])).json<unknown[]>()).toHaveLength(0);
    const list = (await cli.run(["workspace", "--json"])).json<{ name: string; active: boolean }[]>();
    expect(list.find((w) => w.active)?.name).toBe("Cliente B");
    await cli.run(["workspace", "use", "Personal"]);
    expect((await cli.run(["skills", "--json"])).json<unknown[]>()).toHaveLength(1);
  });

  it("skills can be deleted only with --yes", async () => {
    expect((await cli.run(["skills", "delete", teach.skillId])).code).toBe(2);
    expect((await cli.run(["skills", "delete", teach.skillId, "--yes"])).code).toBe(0);
    expect((await cli.run(["skills", "--all", "--json"])).json<unknown[]>()).toHaveLength(0);
  });
});
