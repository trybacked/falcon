import type { Command } from "commander";
import { getSkill, publish, validateForPublish } from "@/modules/anchor/service";
import { approve } from "../confirm";
import type { Host } from "../host";
import { pickSkill } from "../resolve";
import type { Workspace } from "../runtime";
import { renderContent } from "../view";

export interface PublishInput {
  skill?: string;
  note?: string;
  yes?: boolean;
}

/** Publishing is an explicit human approval: the draft is shown, validated, then snapshotted as a version. */
export async function publishSkill(ws: Workspace, input: PublishInput): Promise<void> {
  const { out, t } = ws;
  const picked = await pickSkill(ws, input.skill);
  const skill = await getSkill(ws.ctx, ws.principal, picked.id);
  validateForPublish(skill.draft);
  if (!input.yes) {
    out.note(out.style.bold(skill.draft.name));
    renderContent(ws, skill.draft);
  }
  await approve(ws, t("publish.confirm", { name: skill.draft.name }), input.yes);
  const result = await publish(ws.ctx, ws.principal, picked.id, { approve: true, changeNote: input.note });
  out.result({ skillId: picked.id, ...result }, () => out.success(t(result.created ? "publish.created" : "publish.unchanged", { version: result.version })));
}

export function registerPublish(program: Command, host: Host) {
  program
    .command("publish [skill]")
    .description(host.t("cmd.publish"))
    .option("-n, --note <text>", host.t("opt.note"))
    .option("-y, --yes", host.t("opt.yes"))
    .action(host.workspace<[string | undefined], { note?: string; yes?: boolean }>((ws, [skill], options) => publishSkill(ws, { skill, ...options })));
}
