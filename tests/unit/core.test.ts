import { describe, expect, it } from "vitest";
import { redactSecrets, renderSkillMarkdown, slugify, zipFiles } from "@/modules/anchor/export";
import { claimSignature, mergeProposal } from "@/modules/anchor/merge";
import { countByStatus, emptySkillContent, parseSkillContent, skillContent } from "@/modules/anchor/schema";
import { chunkText } from "@/modules/falcon/documents";
import { nearestFrameIndex, selectFrames } from "@/modules/falcon/capture";
import { createDevProviders } from "@/infrastructure/providers/dev";
import { FOLLOW_UP_CASES, FOLLOW_UP_SKILL, FIXTURE_AS_OF } from "@/modules/nous/fixtures/followUp";
import { evaluateCheck, parseDay } from "@/modules/nous/rules";
import { runSkill } from "@/modules/nous/runner";
import { sanitizeFilename } from "@/modules/sessions/assets";

const asOf = new Date("2026-12-14T10:00:00Z");
const providers = createDevProviders();

describe("rules", () => {
  it("parses ISO and European dates and rejects impossible ones", () => {
    expect(parseDay("2026-12-14")).toBe(parseDay("14/12/2026"));
    expect(parseDay("2026-02-30")).toBeNull();
    expect(parseDay("domani")).toBeNull();
  });

  it("evaluates date checks against the reference day and never guesses on bad input", () => {
    expect(evaluateCheck({ input: "d", operator: "future_date" }, { d: "2026-12-20" }, asOf)).toBe("match");
    expect(evaluateCheck({ input: "d", operator: "past_date" }, { d: "2026-12-20" }, asOf)).toBe("no_match");
    expect(evaluateCheck({ input: "d", operator: "today_date" }, { d: "2026-12-14" }, asOf)).toBe("match");
    expect(evaluateCheck({ input: "d", operator: "future_date" }, { d: "boh" }, asOf)).toBe("indeterminate");
    expect(evaluateCheck({ input: "d", operator: "absent" }, {}, asOf)).toBe("match");
    expect(evaluateCheck({ input: "s", operator: "equals", value: "Gold" }, { s: " gold " }, asOf)).toBe("match");
    expect(evaluateCheck({ input: "s", operator: "equals", value: "x" }, {}, asOf)).toBe("indeterminate");
  });
});

describe("bounded runner (acceptance 5 and 10)", () => {
  it.each(FOLLOW_UP_CASES)("fixture: $name", async ({ inputs, expectedDecision }) => {
    const result = await runSkill(providers, FOLLOW_UP_SKILL, { inputs, caseText: "", asOf: new Date(FIXTURE_AS_OF), locale: "it" });
    expect(result.decision).toBe(expectedDecision);
    expect(result.externalActionsPerformed).toBe(false);
  });

  it("blocks steps whose tool is unavailable instead of pretending to run them", async () => {
    const content = skillContent.parse({
      ...FOLLOW_UP_SKILL,
      tools: [{ name: "crm", description: "", available: false }],
      steps: [{ id: "s1", instruction: "Aggiorna il CRM", status: "confirmed", requiresTool: "crm" }],
      rules: [{ id: "r1", condition: "sempre", decision: "ok", status: "confirmed", check: { input: "proposal_sent_at", operator: "present" }, outcomeCode: "GO" }],
    });
    const result = await runSkill(providers, content, { inputs: { proposal_sent_at: "2026-12-01" }, caseText: "", asOf, locale: "it" });
    expect(result.status).toBe("blocked");
    expect(result.blockedSteps).toEqual([{ id: "s1", instruction: "Aggiorna il CRM", tool: "crm" }]);
    expect(result.humanActions).toEqual(["Approvare e inviare il messaggio esterno finale"]);
  });

  it("sends an 'unknown' deterministic rule to human review", async () => {
    const content = parseSkillContent({
      ...FOLLOW_UP_SKILL,
      rules: [{ id: "r1", condition: "c", decision: "d", status: "unknown", check: { input: "agreed_response_date", operator: "absent" } }],
    });
    const result = await runSkill(providers, content, { inputs: { proposal_sent_at: "2026-12-01" }, caseText: "", asOf, locale: "it" });
    expect(result.status).toBe("human_review");
  });
});

describe("merge (acceptance 6)", () => {
  it("never overwrites confirmed claims, never deletes and never makes tools available", () => {
    const current = parseSkillContent(FOLLOW_UP_SKILL);
    const proposed = structuredClone(current);
    proposed.rules = [{ ...current.rules[0]!, decision: "Qualcosa di diverso", status: "inferred" }];
    proposed.steps = [];
    proposed.tools = [{ name: "gmail", description: "", available: true }];
    const merged = mergeProposal(current, proposed);
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.content.rules[0]!.decision).toBe(current.rules[0]!.decision);
    expect(merged.content.steps).toHaveLength(current.steps.length);
    expect(merged.content.tools).toEqual([{ name: "gmail", description: "", available: false }]);
  });

  it("replaces inferred claims and unions evidence for identical ones", () => {
    const current = emptySkillContent("x");
    current.rules = [{ id: "r1", condition: "a", decision: "b", status: "inferred", evidenceIds: ["e1"] }];
    const proposed = structuredClone(current);
    proposed.rules = [{ id: "r1", condition: "a", decision: "c", status: "confirmed", evidenceIds: ["e2"] }];
    const merged = mergeProposal(current, proposed);
    expect(merged.conflicts).toHaveLength(0);
    expect(merged.content.rules[0]).toMatchObject({ decision: "c", evidenceIds: ["e1", "e2"] });
    expect(countByStatus(merged.content).confirmed).toBe(1);
    expect(claimSignature("rules", merged.content.rules[0]!)).toContain("c");
  });
});

describe("capture and ingestion helpers", () => {
  it("selects frames without near-duplicates and caps the total", () => {
    const f = (timestampMs: number, reason: "interval" | "change") => ({ timestampMs, file: `${timestampMs}`, reason });
    const kept = selectFrames([f(0, "interval"), f(5000, "interval")], [f(5200, "change"), f(9000, "change")], 10);
    expect(kept.map((x) => x.timestampMs)).toEqual([0, 5200, 9000]);
    const many = selectFrames(Array.from({ length: 50 }, (_, i) => f(i * 2000, "interval")), [], 10);
    expect(many).toHaveLength(10);
    expect(nearestFrameIndex([0, 5000, 10000], 6000)).toBe(1);
  });

  it("chunks text on paragraph boundaries", () => {
    const chunks = chunkText(["a".repeat(700), "b".repeat(700), "c"].join("\n\n"), 1000);
    expect(chunks).toEqual(["a".repeat(700), `${"b".repeat(700)}\nc`]);
    expect(chunkText("\n\n  \n")).toEqual([]);
  });

  it("sanitizes file names", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("..\\evil<>.txt")).toBe("evil__.txt");
    expect(sanitizeFilename("")).toBe("file");
  });
});

describe("export", () => {
  it("redacts credentials", () => {
    const text = "key sk-abcdefghijklmnopqrstuv, Bearer abcdefghijklmnopqrstuvwxyz, password=hunter22, AKIAABCDEFGHIJKLMNOP";
    const redacted = redactSecrets(text);
    expect(redacted).not.toMatch(/sk-abc|abcdefghijklmnopqrstuvwxyz|hunter22|AKIA/);
  });

  it("renders portable SKILL.md frontmatter and a zip", () => {
    const md = renderSkillMarkdown(parseSkillContent(FOLLOW_UP_SKILL), { skillId: "id", version: 1 });
    expect(md).toMatch(/^---\nname: preparare-un-follow-up-su-una-proposta\ndescription: "/);
    expect(slugify("Èsempio Nuovo!")).toBe("esempio-nuovo");
    expect(zipFiles([{ name: "SKILL.md", content: md }]).length).toBeGreaterThan(50);
  });
});
