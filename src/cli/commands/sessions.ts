import type { Command } from "commander";
import { deleteSession, getSession, listSessions } from "@/modules/sessions/service";
import { approve } from "../confirm";
import type { Host } from "../host";
import { resolveSession } from "../resolve";
import type { Workspace } from "../runtime";
import { renderSession, shortId } from "../view";

export async function listAllSessions(ws: Workspace): Promise<void> {
  const { out, t } = ws;
  const sessions = await listSessions(ws.ctx, ws.principal);
  out.result(sessions, (rows) => {
    if (!rows.length) return out.line(t("sessions.empty"));
    out.table(
      [t("col.id"), t("col.title"), t("col.mode"), t("col.skill"), t("col.updated")],
      rows.map((s) => [shortId(s.id), s.title, t(`mode.${s.mode}`), s.skillName, s.updatedAt.toISOString().slice(0, 16).replace("T", " ")]),
    );
  });
}

export async function showSession(ws: Workspace, ref: string): Promise<void> {
  const session = await resolveSession(ws, ref);
  const view = await getSession(ws.ctx, ws.principal, session.id);
  ws.out.result(view, (data) => renderSession(ws, data));
}

export async function removeSession(ws: Workspace, ref: string, yes?: boolean): Promise<void> {
  const session = await resolveSession(ws, ref);
  await approve(ws, ws.t("sessions.confirmDelete", { title: session.title }), yes);
  await deleteSession(ws.ctx, ws.principal, session.id);
  ws.out.result({ sessionId: session.id, deleted: true }, () => ws.out.success(ws.t("sessions.deleted", { title: session.title })));
}

export function registerSessions(program: Command, host: Host) {
  const sessions = program.command("sessions").description(host.t("cmd.sessions"));
  sessions.command("list", { isDefault: true }).description(host.t("cmd.sessionsList")).action(host.workspace<[], object>((ws) => listAllSessions(ws)));
  sessions.command("show <session>").description(host.t("cmd.sessionsShow")).action(host.workspace<[string], object>((ws, [ref]) => showSession(ws, ref)));
  sessions
    .command("delete <session>")
    .description(host.t("cmd.sessionsDelete"))
    .option("-y, --yes", host.t("opt.yes"))
    .action(host.workspace<[string], { yes?: boolean }>((ws, [ref], options) => removeSession(ws, ref, options.yes)));
}
