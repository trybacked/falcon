import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "@/infrastructure/context";
import { skillTests } from "@/infrastructure/db/schema";
import { getVersion, loadSkillRow } from "@/modules/anchor/service";
import type { Principal } from "@/modules/auth/service";
import { requireUser } from "@/modules/auth/service";
import { startTeaching } from "@/modules/falcon/interview";
import { AppError, conflict, notFound } from "@/shared/errors";
import { FIXTURE_AS_OF, FOLLOW_UP_CASES } from "./fixtures/followUp";
import { runSkill, type RunResult } from "./runner";

export type TestRow = typeof skillTests.$inferSelect;
type Outcome = TestRow["outcome"];

export const createTestInput = z.object({
  version: z.number().int().positive().optional(),
  inputs: z.record(z.string().max(100), z.string().max(2000)).default({}),
  caseText: z.string().max(8000).default(""),
  expectedOutcome: z.string().max(2000).optional(),
  expectedDecision: z.string().trim().max(60).optional(),
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const judgeInput = z.object({
  judgment: z.enum(["pass", "fail"]),
  correction: z.string().trim().max(4000).optional(),
});

const normalize = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "_");

/** pass/fail only from an explicit expectation; otherwise the user judges. Missing info is reported as such. */
export function autoOutcome(result: RunResult, expectedDecision?: string): Outcome {
  if (expectedDecision) return normalize(result.decision) === normalize(expectedDecision) ? "pass" : "fail";
  return result.status === "needs_information" ? "needs_information" : "pending";
}

async function executeTest(
  ctx: AppContext,
  principal: Principal,
  skillId: string,
  input: z.output<typeof createTestInput>,
  environment: "manual" | "fixture",
  locale: "it" | "en",
) {
  const userId = requireUser(principal);
  const skill = await loadSkillRow(ctx.db, principal.workspaceId, skillId);
  const version = input.version ?? skill.latestVersion;
  if (version < 1) throw conflict("Pubblica una versione prima di testare la competenza");
  const { content } = await getVersion(ctx, principal, skillId, version);
  const result = await runSkill(ctx.providers, content, {
    inputs: input.inputs,
    caseText: input.caseText,
    asOf: input.asOf ? new Date(`${input.asOf}T00:00:00Z`) : new Date(),
    locale,
  });
  const [row] = await ctx.db
    .insert(skillTests)
    .values({
      workspaceId: principal.workspaceId,
      skillId,
      version,
      environment,
      inputs: result.inputs,
      caseText: input.caseText || null,
      expectedOutcome: input.expectedOutcome,
      expectedDecision: input.expectedDecision ? normalize(input.expectedDecision) : null,
      result: result as unknown as Record<string, unknown>,
      outcome: autoOutcome(result, input.expectedDecision),
      judgedBy: input.expectedDecision ? userId : null,
      judgedAt: input.expectedDecision ? new Date() : null,
      createdBy: userId,
    })
    .returning();
  return row!;
}

export async function createTest(ctx: AppContext, principal: Principal, skillId: string, raw: unknown, locale: "it" | "en") {
  return executeTest(ctx, principal, skillId, createTestInput.parse(raw), "manual", locale);
}

/** Runs the bundled synthetic cases against the skill's published version (test environment, not a CRM). */
export async function runFixtureCases(ctx: AppContext, principal: Principal, skillId: string, locale: "it" | "en") {
  const rows = [];
  for (const c of FOLLOW_UP_CASES) {
    rows.push(
      await executeTest(
        ctx,
        principal,
        skillId,
        createTestInput.parse({ inputs: c.inputs, expectedDecision: c.expectedDecision, expectedOutcome: c.name, asOf: FIXTURE_AS_OF }),
        "fixture",
        locale,
      ),
    );
  }
  return rows;
}

export async function getTest(ctx: AppContext, principal: Principal, id: string) {
  const [row] = await ctx.db
    .select()
    .from(skillTests)
    .where(and(eq(skillTests.id, id), eq(skillTests.workspaceId, principal.workspaceId)));
  if (!row) throw notFound("Test");
  return row;
}

export async function listTests(ctx: AppContext, principal: Principal, skillId: string) {
  await loadSkillRow(ctx.db, principal.workspaceId, skillId);
  return ctx.db.select().from(skillTests).where(eq(skillTests.skillId, skillId)).orderBy(desc(skillTests.createdAt));
}

/** Records the user's judgment. A correction is fed back through the interview so the draft can be fixed. */
export async function judgeTest(ctx: AppContext, principal: Principal, id: string, raw: unknown, locale: "it" | "en") {
  const userId = requireUser(principal);
  const input = judgeInput.parse(raw);
  const test = await getTest(ctx, principal, id);
  if (input.judgment === "pass" && input.correction) throw new AppError("validation_failed", "Una correzione richiede un esito 'fail'");
  const [row] = await ctx.db
    .update(skillTests)
    .set({ outcome: input.judgment, judgedBy: userId, judgedAt: new Date(), correction: input.correction ?? null })
    .where(eq(skillTests.id, id))
    .returning();
  let correctionSessionId: string | null = null;
  if (input.correction) {
    const result = test.result as unknown as RunResult;
    const goal = [
      `Correzione dal test: ${input.correction}`,
      `Caso: ${JSON.stringify(test.inputs)}${test.caseText ? ` ${test.caseText}` : ""}`,
      `Risultato ottenuto: ${result.decision}${test.expectedOutcome ? `; atteso: ${test.expectedOutcome}` : ""}`,
    ].join("\n");
    const started = await startTeaching(ctx, principal, { goal, mode: "explain", skillId: test.skillId }, locale, "correction");
    correctionSessionId = started.sessionId;
  }
  return { test: row!, correctionSessionId };
}
