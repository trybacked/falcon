import type { Command } from "commander";
import { createTest, judgeTest, runFixtureCases, type TestRow } from "@/modules/nous/tests";
import { ExitCode, UsageError, type ExitCodeValue } from "../errors";
import { requireGateway } from "../gateway";
import type { Host } from "../host";
import { addCaseOptions, readCase, type CaseOptions } from "../input";
import { pickSkill, resolveTest } from "../resolve";
import type { Workspace } from "../runtime";
import { renderTest } from "../view";

export type TestInput = CaseOptions & { skill?: string; fixtures?: boolean; expect?: string };

const outcomeCode = (tests: TestRow[]): ExitCodeValue => (tests.some((t) => t.outcome === "fail") ? ExitCode.failure : ExitCode.ok);

/** Runs a published skill on a case (or on the bundled synthetic cases) and stores the result as a test. */
export async function testSkill(ws: Workspace, input: TestInput): Promise<ExitCodeValue> {
  requireGateway(ws);
  const picked = await pickSkill(ws, input.skill);
  const tests = input.fixtures
    ? await runFixtureCases(ws.ctx, ws.principal, picked.id, ws.locale)
    : [
        await createTest(
          ws.ctx,
          ws.principal,
          picked.id,
          { version: input.version, ...(await readCase(ws, input)), expectedDecision: input.expect, asOf: input.asOf },
          ws.locale,
        ),
      ];
  ws.out.result(tests, (rows) => rows.forEach((row, index) => (index ? ws.out.line() : undefined, renderTest(ws, row))));
  return outcomeCode(tests);
}

export interface JudgeInput {
  test: string;
  judgment: "pass" | "fail";
  correction?: string;
}

/** Records the verdict on a test; a correction is fed back into the interview so the draft can be fixed. */
export async function judge(ws: Workspace, input: JudgeInput): Promise<void> {
  if (input.correction) requireGateway(ws);
  const test = await resolveTest(ws, input.test);
  const result = await judgeTest(ws.ctx, ws.principal, test.id, { judgment: input.judgment, correction: input.correction }, ws.locale);
  ws.out.result({ testId: result.test.id, outcome: result.test.outcome, correctionSessionId: result.correctionSessionId }, () => {
    ws.out.success(ws.t("judge.recorded", { outcome: result.test.outcome }));
    if (result.correctionSessionId) ws.out.line(ws.t("judge.continue", { session: result.correctionSessionId }));
  });
}

export function registerTest(program: Command, host: Host) {
  addCaseOptions(program.command("test [skill]").description(host.t("cmd.test")).option("--fixtures", host.t("opt.fixtures")).option("--expect <decision>", host.t("opt.expect")), host).action(
    host.workspace<[string | undefined], CaseOptions & { fixtures?: boolean; expect?: string }>((ws, [skill], options) => testSkill(ws, { skill, ...options })),
  );
}

export function registerJudge(program: Command, host: Host) {
  program
    .command("judge <test> <judgment>")
    .description(host.t("cmd.judge"))
    .option("-c, --correction <text>", host.t("opt.correction"))
    .action(
      host.workspace<[string, string], { correction?: string }>((ws, [test, judgment], options) => {
        if (judgment !== "pass" && judgment !== "fail") throw new UsageError(ws.t("judge.invalid"));
        return judge(ws, { test, judgment, correction: options.correction });
      }),
    );
}
