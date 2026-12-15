import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getSkill, publish, updateDraft } from "@/modules/anchor/service";
import { postMessage, startTeaching } from "@/modules/falcon/interview";
import { createTest } from "@/modules/nous/tests";
import { getSession } from "@/modules/sessions/service";
import { buildExport } from "@/modules/anchor/export";
import { createTestEnv, newUser, type TestEnv } from "../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.dispose());

const first = "Voglio insegnare come preparare un follow-up su una proposta senza risposta";

describe("Milestone 1: teach by explaining (dev provider)", () => {
  it("runs the whole loop: interview → review → approve → test → export", async () => {
    const { ctx } = env;
    const { principal } = await newUser(ctx);
    const started = await startTeaching(ctx, principal, { goal: first, mode: "explain" }, "it");
    expect(started.error).toBeNull();
    expect(started.reply?.content).toMatch(/Quando inizia/);

    await postMessage(ctx, principal, started.sessionId, { content: "Trigger: una proposta inviata è in attesa di risposta" });
    await postMessage(ctx, principal, started.sessionId, { content: "Input: proposal_sent_at, agreed_response_date (facoltativo)" });
    await postMessage(ctx, principal, started.sessionId, { content: "1. Controllo la data di risposta concordata\n2. Preparo una bozza di sollecito" });
    const afterRules = await postMessage(ctx, principal, started.sessionId, {
      content: "Se la data di risposta concordata è futura, allora attendo\nSe la data concordata è passata, allora preparo il sollecito",
    });
    expect(afterRules.assistantMessage.content).toMatch(/eccezioni/i);
    await postMessage(ctx, principal, started.sessionId, { content: "Eccezione: se la data di risposta è ambigua chiedo a una persona" });
    await postMessage(ctx, principal, started.sessionId, { content: "Risultato: una bozza di follow-up oppure la spiegazione del perché attendere" });
    const last = await postMessage(ctx, principal, started.sessionId, { content: "Umano: approvare il messaggio esterno finale" });
    expect(last.assistantMessage.content).toMatch(/competenza proposta/);

    const skill = await getSkill(ctx, principal, started.skillId);
    expect(skill.status).toBe("draft");
    expect(skill.draft.steps).toHaveLength(2);
    expect(skill.draft.rules).toHaveLength(2);
    expect(skill.draft.rules.every((r) => r.status === "confirmed" && r.evidenceIds.length === 1)).toBe(true);
    expect(skill.evidence.length).toBeGreaterThan(0);

    // Edit: add a machine-checkable form to the first rule, attributable to the user.
    const draft = structuredClone(skill.draft);
    draft.rules[0]!.check = { input: "agreed_response_date", operator: "future_date" };
    draft.rules[0]!.outcomeCode = "WAIT";
    draft.rules[1]!.check = { input: "agreed_response_date", operator: "past_date" };
    draft.rules[1]!.outcomeCode = "SEND";
    const edited = await updateDraft(ctx, principal, started.skillId, { content: draft, baseRevision: skill.draftRevision });
    expect(edited.draft.rules[0]!.editedBy?.userId).toBe(principal.userId);
    await expect(updateDraft(ctx, principal, started.skillId, { content: draft, baseRevision: skill.draftRevision })).rejects.toThrow(/modificata/);

    await expect(createTest(ctx, principal, started.skillId, { inputs: {} }, "it")).rejects.toThrow(/Pubblica/);
    const published = await publish(ctx, principal, started.skillId, { approve: true });
    expect(published).toEqual({ version: 1, created: true });
    expect(await publish(ctx, principal, started.skillId, { approve: true })).toEqual({ version: 1, created: false });

    // Fresh retrieval without the previous chat: skill + version only.
    const reloaded = await getSkill(ctx, principal, started.skillId);
    expect(reloaded.status).toBe("published");
    expect(reloaded.latestVersion).toBe(1);

    const wait = await createTest(
      ctx,
      principal,
      started.skillId,
      { inputs: { proposal_sent_at: "2026-12-01", agreed_response_date: "2026-12-20" }, asOf: "2026-12-14", expectedDecision: "WAIT" },
      "it",
    );
    expect(wait.outcome).toBe("pass");
    const missing = await createTest(ctx, principal, started.skillId, { inputs: { agreed_response_date: "2026-12-20" } }, "it");
    expect(missing.outcome).toBe("needs_information");
    expect((missing.result as { missingInputs: string[] }).missingInputs).toEqual(["proposal_sent_at"]);
    expect((wait.result as { externalActionsPerformed: boolean }).externalActionsPerformed).toBe(false);

    const bundle = await buildExport(ctx, principal, started.skillId, 1);
    expect(bundle.files.map((f) => f.name)).toEqual(["SKILL.md", "skill.json"]);
    expect(bundle.files[0]!.content).toMatch(/^---\nname: [a-z0-9-]+\ndescription: /);

    const view = await getSession(ctx, principal, started.sessionId);
    expect(view.messages.length).toBeGreaterThan(10);
  });

  it("preserves uncertainty when the user does not know", async () => {
    const { ctx } = env;
    const { principal } = await newUser(ctx);
    const started = await startTeaching(ctx, principal, { goal: "Gestire un reclamo cliente", mode: "explain" }, "it");
    await postMessage(ctx, principal, started.sessionId, { content: "non so" });
    const skill = await getSkill(ctx, principal, started.skillId);
    const q = skill.draft.openQuestions.find((x) => x.id === "q-trigger");
    expect(q?.status).toBe("unknown");
    expect(skill.draft.trigger).toBe("");
  });

  it("asks about vague rules instead of inventing a criterion", async () => {
    const { ctx } = env;
    const { principal } = await newUser(ctx);
    const started = await startTeaching(ctx, principal, { goal: "Sollecitare i clienti", mode: "explain" }, "it");
    const r = await postMessage(ctx, principal, started.sessionId, { content: "Se il cliente di solito non risponde, allora lo chiamo" });
    expect(r.assistantMessage.content).toMatch(/vaga/);
    const skill = await getSkill(ctx, principal, started.skillId);
    expect(skill.draft.rules[0]!.status).toBe("inferred");
  });
});
