import { eq } from "drizzle-orm";
import { skillTests } from "@/infrastructure/db/schema";
import { listSkills } from "@/modules/anchor/service";
import { listSessions } from "@/modules/sessions/service";
import { AppError } from "@/shared/errors";
import { UsageError } from "./errors";
import type { Workspace } from "./runtime";

/** Unique-prefix lookup, so users can type `3f2a` instead of a full UUID. */
function matchId<T extends { id: string }>(rows: T[], ref: string, ws: Workspace, noun: string): T {
  const wanted = ref.trim().toLowerCase();
  const exact = rows.find((r) => r.id === wanted);
  if (exact) return exact;
  const matches = wanted.length >= 4 ? rows.filter((r) => r.id.startsWith(wanted)) : [];
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new UsageError(ws.t("error.ambiguousId", { noun, ref }));
  throw new AppError("not_found", ws.t("error.notFound", { noun, ref }));
}

export async function resolveSkill(ws: Workspace, ref: string) {
  return matchId(await listSkills(ws.ctx, ws.principal), ref, ws, ws.t("noun.skill"));
}

export async function resolveSession(ws: Workspace, ref: string) {
  return matchId(await listSessions(ws.ctx, ws.principal), ref, ws, ws.t("noun.session"));
}

export async function resolveTest(ws: Workspace, ref: string) {
  const rows = await ws.ctx.db.select({ id: skillTests.id }).from(skillTests).where(eq(skillTests.workspaceId, ws.principal.workspaceId));
  return matchId(rows, ref, ws, ws.t("noun.test"));
}

/** Most recently updated session, for `falcon resume` without arguments. */
export async function latestSession(ws: Workspace) {
  const [latest] = await listSessions(ws.ctx, ws.principal);
  if (!latest) throw new AppError("not_found", ws.t("error.noSessions"));
  return latest;
}

/** The skill named by `ref`, or (on a TTY) one picked from the library. */
export async function pickSkill(ws: Workspace, ref?: string) {
  if (ref) return resolveSkill(ws, ref);
  const skills = (await listSkills(ws.ctx, ws.principal)).filter((s) => s.status !== "archived");
  if (!skills.length) throw new AppError("not_found", ws.t("error.noSkills"));
  if (!ws.prompt.interactive) throw new UsageError(ws.t("input.required", { what: ws.t("noun.skill") }));
  const id = await ws.prompt.choose(
    ws.t("pick.skill"),
    skills.map((s) => ({ value: s.id, label: `${s.name}  (${s.id.slice(0, 8)} · ${ws.t(`status.${s.status}`)})` })),
  );
  return skills.find((s) => s.id === id)!;
}