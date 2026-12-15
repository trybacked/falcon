import type { AppContext } from "@/infrastructure/context";
import type { Principal } from "@/modules/auth/service";
import { conflict } from "@/shared/errors";
import { getVersion, loadSkillRow } from "./service";

/** What an authorized AI agent may retrieve: the latest approved version only, never drafts or evidence. */
export async function getPublishedForAgent(ctx: AppContext, principal: Principal, skillId: string) {
  const skill = await loadSkillRow(ctx.db, principal.workspaceId, skillId);
  if (skill.latestVersion < 1) throw conflict("La competenza non è ancora pubblicata");
  const { content, version } = await getVersion(ctx, principal, skillId, skill.latestVersion);
  return { id: skill.id, name: content.name, version: version.version, approvedAt: version.approvedAt, content };
}
