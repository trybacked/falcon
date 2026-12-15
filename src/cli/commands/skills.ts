import type { Command } from "commander";
import { deleteSkill, getSkill, history, listSkills, setArchived, type SkillStatus } from "@/modules/anchor/service";
import { approve } from "../confirm";
import type { Host } from "../host";
import { resolveSkill } from "../resolve";
import type { Workspace } from "../runtime";
import { shortId } from "../view";

export interface ListSkillsInput {
  status?: SkillStatus;
  all?: boolean;
}

export async function listLibrary(ws: Workspace, input: ListSkillsInput): Promise<void> {
  const { out, t } = ws;
  const skills = (await listSkills(ws.ctx, ws.principal)).filter((s) => (input.status ? s.status === input.status : input.all || s.status !== "archived"));
  out.result(skills, (rows) => {
    if (!rows.length) return out.line(t("skills.empty"));
    out.table(
      [t("col.id"), t("col.name"), t("col.status"), t("col.version"), t("col.sessions")],
      rows.map((s) => [shortId(s.id), s.name, t(`status.${s.status}`), s.latestVersion ? `v${s.latestVersion}` : "-", String(s.sessionCount)]),
    );
  });
}

/** Archiving hides a skill from the default library without deleting anything. */
export async function archiveSkill(ws: Workspace, ref: string, archived: boolean): Promise<void> {
  const skill = await resolveSkill(ws, ref);
  await setArchived(ws.ctx, ws.principal, skill.id, archived);
  ws.out.result({ skillId: skill.id, archived }, () => ws.out.success(ws.t(archived ? "skills.archived" : "skills.restored", { name: skill.name })));
}

export async function removeSkill(ws: Workspace, ref: string, yes?: boolean): Promise<void> {
  const skill = await resolveSkill(ws, ref);
  await approve(ws, ws.t("skills.confirmDelete", { name: skill.name }), yes);
  await deleteSkill(ws.ctx, ws.principal, skill.id);
  ws.out.result({ skillId: skill.id, deleted: true }, () => ws.out.success(ws.t("skills.deleted", { name: skill.name })));
}

/** Draft revisions and approved versions of a skill, newest first. */
export async function showHistory(ws: Workspace, ref: string): Promise<void> {
  const { out, t } = ws;
  const skill = await resolveSkill(ws, ref);
  const [{ revisions }, detail] = await Promise.all([history(ws.ctx, ws.principal, skill.id), getSkill(ws.ctx, ws.principal, skill.id)]);
  out.result({ skillId: skill.id, versions: detail.versions, revisions }, (data) => {
    out.heading(t("history.versions"));
    if (!data.versions.length) out.line(`  ${t("view.noVersion")}`);
    for (const v of data.versions) out.line(`  v${v.version}  ${v.approvedAt.toISOString()}${v.changeNote ? `  ${v.changeNote}` : ""}`);
    out.line();
    out.heading(t("history.revisions"));
    for (const r of data.revisions) out.line(`  r${r.revision}  ${r.createdAt.toISOString()}  ${r.source}`);
  });
}

export function registerSkills(program: Command, host: Host) {
  const skills = program.command("skills").description(host.t("cmd.skills"));
  skills
    .command("list", { isDefault: true })
    .description(host.t("cmd.skillsList"))
    .option("--status <status>", host.t("opt.status"))
    .option("--all", host.t("opt.all"))
    .action(host.workspace<[], { status?: SkillStatus; all?: boolean }>((ws, _args, options) => listLibrary(ws, options)));
  skills.command("archive <skill>").description(host.t("cmd.skillsArchive")).action(host.workspace<[string], object>((ws, [ref]) => archiveSkill(ws, ref, true)));
  skills.command("restore <skill>").description(host.t("cmd.skillsRestore")).action(host.workspace<[string], object>((ws, [ref]) => archiveSkill(ws, ref, false)));
  skills
    .command("delete <skill>")
    .description(host.t("cmd.skillsDelete"))
    .option("-y, --yes", host.t("opt.yes"))
    .action(host.workspace<[string], { yes?: boolean }>((ws, [ref], options) => removeSkill(ws, ref, options.yes)));
  program.command("history <skill>").description(host.t("cmd.history")).action(host.workspace<[string], object>((ws, [ref]) => showHistory(ws, ref)));
}
