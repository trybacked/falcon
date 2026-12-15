import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildExport } from "@/modules/anchor/export";
import { getPublishedForAgent } from "@/modules/anchor/agent";
import { parseSkillContent } from "@/modules/anchor/schema";
import { applyProposal, createSkill, getSkill, publish, resolveConflict, updateDraft } from "@/modules/anchor/service";
import { createApiKey, principalFromApiKey } from "@/modules/auth/service";
import { startTeaching } from "@/modules/falcon/interview";
import { FOLLOW_UP_SKILL } from "@/modules/nous/fixtures/followUp";
import { createTest } from "@/modules/nous/tests";
import { getSession } from "@/modules/sessions/service";
import { createTestEnv, newUser, type TestEnv } from "../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.dispose());

async function publishedSkill(label: string) {
  const { ctx } = env;
  const { principal } = await newUser(ctx, label);
  const skill = await createSkill(ctx, principal.workspaceId, principal.userId!, FOLLOW_UP_SKILL.name, FOLLOW_UP_SKILL);
  await publish(ctx, principal, skill.id, { approve: true });
  return { principal, skillId: skill.id };
}

describe("cross-workspace isolation (acceptance 8)", () => {
  it("denies every read and write on another workspace's resources", async () => {
    const { ctx } = env;
    const owner = await publishedSkill("owner");
    const intruder = (await newUser(ctx, "intruder")).principal;
    const session = await startTeaching(ctx, owner.principal, { goal: "Gestire un reclamo", mode: "explain" }, "it");

    const attempts: Promise<unknown>[] = [
      getSkill(ctx, intruder, owner.skillId),
      updateDraft(ctx, intruder, owner.skillId, { content: FOLLOW_UP_SKILL, baseRevision: 1 }),
      publish(ctx, intruder, owner.skillId, { approve: true }),
      createTest(ctx, intruder, owner.skillId, { inputs: {} }, "it"),
      buildExport(ctx, intruder, owner.skillId, 1),
      getSession(ctx, intruder, session.sessionId),
    ];
    for (const result of await Promise.allSettled(attempts)) {
      expect(result.status).toBe("rejected");
      expect((result as PromiseRejectedResult).reason).toMatchObject({ code: "not_found" });
    }
  });

  it("API keys are scoped to their workspace and read published skills only", async () => {
    const { ctx } = env;
    const owner = await publishedSkill("keys");
    const other = await publishedSkill("other");
    const key = await createApiKey(ctx, owner.principal, "agent");
    const agent = await principalFromApiKey(ctx, key.key);
    expect(agent).toMatchObject({ kind: "apiKey", readOnly: true, workspaceId: owner.principal.workspaceId });

    const view = await getPublishedForAgent(ctx, agent!, owner.skillId);
    expect(view.version).toBe(1);
    expect(Object.keys(view).sort()).toEqual(["approvedAt", "content", "id", "name", "version"]);
    await expect(getPublishedForAgent(ctx, agent!, other.skillId)).rejects.toMatchObject({ code: "not_found" });
    await expect(publish(ctx, agent!, owner.skillId, { approve: true })).rejects.toThrow();
    await expect(updateDraft(ctx, agent!, owner.skillId, { content: FOLLOW_UP_SKILL, baseRevision: 1 })).rejects.toThrow();
    expect(await principalFromApiKey(ctx, "bk_invalidinvalidinvalid")).toBeNull();
  });
});

describe("conflicting demonstrations (acceptance 6)", () => {
  it("never changes the published version silently and requires an explicit resolution", async () => {
    const { ctx } = env;
    const { principal, skillId } = await publishedSkill("conflict");
    const before = await getSkill(ctx, principal, skillId);
    const rule = before.draft.rules.find((r) => r.status === "confirmed")!;

    const proposal = parseSkillContent(structuredClone(before.draft));
    proposal.rules = [{ ...rule, decision: "Chiamo il cliente invece di scrivere", status: "inferred", check: undefined, outcomeCode: undefined }];
    const applied = await applyProposal(ctx, skillId, proposal, {
      source: "analysis",
      sessionId: (await startTeaching(ctx, principal, { goal: "Integrare il follow-up", mode: "show", skillId }, "it")).sessionId,
      userId: principal.userId,
      allowedEvidenceIds: new Set(),
    });
    expect(applied.newConflicts).toBe(1);

    // The confirmed draft claim and the published version are untouched.
    const after = await getSkill(ctx, principal, skillId);
    expect(after.draft.rules.find((r) => r.id === rule.id)!.decision).toBe(rule.decision);
    expect(after.latestVersion).toBe(1);
    expect(after.conflicts).toHaveLength(1);
    await expect(publish(ctx, principal, skillId, { approve: true })).rejects.toMatchObject({ code: "conflict" });

    // Explicit "replace" updates the draft only; publishing then creates version 2, version 1 stays immutable.
    await resolveConflict(ctx, principal, skillId, after.conflicts[0]!.id, { resolution: "replace" });
    const resolved = await getSkill(ctx, principal, skillId);
    expect(resolved.draft.rules.find((r) => r.id === rule.id)!.decision).toBe("Chiamo il cliente invece di scrivere");
    expect(await publish(ctx, principal, skillId, { approve: true })).toEqual({ version: 2, created: true });
    const v1 = await buildExport(ctx, principal, skillId, 1);
    expect(v1.files[1]!.content).toContain(rule.decision);
  });

  it("does not re-open an already resolved identical conflict", async () => {
    const { ctx } = env;
    const { principal, skillId } = await publishedSkill("dedupe");
    const skill = await getSkill(ctx, principal, skillId);
    const rule = skill.draft.rules.find((r) => r.status === "confirmed")!;
    const proposal = parseSkillContent(structuredClone(skill.draft));
    proposal.rules = [{ ...rule, decision: "Alternativa", status: "inferred", check: undefined, outcomeCode: undefined }];
    const sessionId = (await startTeaching(ctx, principal, { goal: "Integrare", mode: "show", skillId }, "it")).sessionId;
    const opts = { source: "analysis" as const, sessionId, userId: principal.userId, allowedEvidenceIds: new Set<string>() };
    expect((await applyProposal(ctx, skillId, proposal, opts)).newConflicts).toBe(1);
    expect((await applyProposal(ctx, skillId, proposal, opts)).newConflicts).toBe(0);
  });
});

describe("export safety (acceptance 7)", () => {
  it("contains no raw media, source excerpts or credentials by default", async () => {
    const { ctx } = env;
    const { principal, skillId } = await publishedSkill("export");
    const skill = await getSkill(ctx, principal, skillId);
    const draft = structuredClone(skill.draft);
    draft.purpose = "Usa la chiave sk-abcdefghijklmnopqrstuvwx e password: hunter22secret per accedere";
    await updateDraft(ctx, principal, skillId, { content: draft, baseRevision: skill.draftRevision });
    await publish(ctx, principal, skillId, { approve: true });

    const bundle = await buildExport(ctx, principal, skillId, 2);
    const all = bundle.files.map((f) => f.content).join("\n");
    expect(all).not.toMatch(/sk-abcdefghijklmnopqrstuvwx|hunter22secret/);
    expect(all).toContain("[REDACTED]");
    expect(bundle.files.map((f) => f.name)).toEqual(["SKILL.md", "skill.json"]);
    expect(JSON.parse(bundle.files[1]!.content).excludedByDefault).toContain("raw recordings");
  });
});

describe("unapproved external processing (acceptance 10)", () => {
  it("keeps the session and reports provider_not_approved instead of calling out", async () => {
    const strict = await createTestEnv({ AI_GATEWAY_API_KEY: "test-key", EXTERNAL_PROCESSING_APPROVED: "false" });
    try {
      const { principal } = await newUser(strict.ctx, "strict");
      const started = await startTeaching(strict.ctx, principal, { goal: "Gestire un reclamo", mode: "explain" }, "it");
      expect(started.reply).toBeNull();
      expect(started.error?.code).toBe("provider_not_approved");
      const view = await getSession(strict.ctx, principal, started.sessionId);
      expect(view.messages).toHaveLength(1);
    } finally {
      await strict.dispose();
    }
  });
});
