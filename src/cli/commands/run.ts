import type { Command } from "commander";
import { getVersion, loadSkillRow } from "@/modules/anchor/service";
import { runSkill } from "@/modules/nous/runner";
import { conflict } from "@/shared/errors";
import { requireGateway } from "../gateway";
import type { Host } from "../host";
import { addCaseOptions, readCase, type CaseOptions } from "../input";
import { pickSkill } from "../resolve";
import type { Workspace } from "../runtime";
import { renderRunResult } from "../view";

export type RunInput = CaseOptions & { skill?: string };

/** Applies a published skill to a case and prints the result. Nothing is stored and nothing is sent anywhere. */
export async function runPublishedSkill(ws: Workspace, input: RunInput): Promise<void> {
  requireGateway(ws);
  const picked = await pickSkill(ws, input.skill);
  const row = await loadSkillRow(ws.ctx.db, ws.principal.workspaceId, picked.id);
  const version = input.version ?? row.latestVersion;
  const { inputs, caseText } = await readCase(ws, input);
  if (version < 1) throw conflict(ws.t("export.notPublished"));
  const { content } = await getVersion(ws.ctx, ws.principal, picked.id, version);
  const result = await runSkill(ws.ctx.providers, content, {
    inputs,
    caseText,
    asOf: input.asOf ? new Date(`${input.asOf}T00:00:00Z`) : new Date(),
    locale: ws.locale,
  });
  ws.out.result(result, (data) => renderRunResult(ws, data));
}

export function registerRun(program: Command, host: Host) {
  addCaseOptions(program.command("run [skill]").description(host.t("cmd.run")), host).action(
    host.workspace<[string | undefined], CaseOptions>((ws, [skill], options) => runPublishedSkill(ws, { skill, ...options })),
  );
}
