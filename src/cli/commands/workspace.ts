import type { Command } from "commander";
import { createLocalWorkspace } from "@/modules/auth/local";
import { listWorkspaces } from "@/modules/auth/service";
import { UsageError } from "../errors";
import type { Host } from "../host";
import type { Workspace } from "../runtime";
import { shortId } from "../view";

async function showWorkspaces(ws: Workspace): Promise<void> {
  const { out, t } = ws;
  const workspaces = await listWorkspaces(ws.ctx, ws.principal);
  out.result(
    workspaces.map((w) => ({ ...w, active: w.id === ws.principal.workspaceId })),
    (rows) =>
      out.table(
        ["", t("col.id"), t("col.name")],
        rows.map((w) => [w.active ? "*" : "", shortId(w.id), w.name]),
      ),
  );
}

async function addWorkspace(ws: Workspace, name: string): Promise<void> {
  const principal = await createLocalWorkspace(ws.ctx, ws.principal, name);
  ws.profile.update({ workspaceId: principal.workspaceId });
  ws.out.result({ workspaceId: principal.workspaceId, name }, () => ws.out.success(ws.t("workspace.created", { name })));
}

async function useWorkspace(ws: Workspace, ref: string): Promise<void> {
  const workspaces = await listWorkspaces(ws.ctx, ws.principal);
  const matches = workspaces.filter((w) => w.id.startsWith(ref.toLowerCase()) || w.name === ref);
  if (matches.length !== 1) throw new UsageError(ws.t("error.notFound", { noun: ws.t("noun.workspace"), ref }));
  const [chosen] = matches;
  ws.profile.update({ workspaceId: chosen!.id });
  ws.out.result({ workspaceId: chosen!.id, name: chosen!.name }, () => ws.out.success(ws.t("workspace.switched", { name: chosen!.name })));
}

export function registerWorkspace(program: Command, host: Host) {
  const workspace = program.command("workspace").description(host.t("cmd.workspace"));
  workspace.command("list", { isDefault: true }).description(host.t("cmd.workspaceList")).action(host.workspace<[], object>((ws) => showWorkspaces(ws)));
  workspace.command("create <name>").description(host.t("cmd.workspaceCreate")).action(host.workspace<[string], object>((ws, [name]) => addWorkspace(ws, name)));
  workspace.command("use <workspace>").description(host.t("cmd.workspaceUse")).action(host.workspace<[string], object>((ws, [ref]) => useWorkspace(ws, ref)));
}
