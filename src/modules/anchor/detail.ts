import type { AppContext } from "@/infrastructure/context";
import type { Principal } from "@/modules/auth/service";
import { skillRepresentations } from "./export";
import { getSkill } from "./service";

/** The skill as the product shows it: the editable draft plus its Markdown and JSON representations. */
export async function getSkillDetail(ctx: AppContext, principal: Principal, id: string) {
  const skill = await getSkill(ctx, principal, id);
  return { ...skill, representations: skillRepresentations(skill.draft, { skillId: skill.id, version: skill.latestVersion }) };
}
