import type { AppContext } from "@/infrastructure/context";
import { createSkill, publish } from "@/modules/anchor/service";
import { register, type Principal } from "@/modules/auth/service";
import { FOLLOW_UP_SKILL } from "./followUp";

export const DEMO_EMAIL = "demo@backed.local";
export const DEMO_PASSWORD = "demo-password-123";

/** Synthetic demo workspace: one published follow-up skill. Labelled as demo data. */
export async function seedDemo(ctx: AppContext) {
  const { user, workspaceId } = await register(ctx, {
    email: DEMO_EMAIL,
    name: "Demo",
    password: DEMO_PASSWORD,
    workspaceName: "Workspace demo (dati sintetici)",
  });
  const principal: Principal = { kind: "user", userId: user.id, workspaceId, role: "owner", readOnly: false };
  const skill = await createSkill(ctx, workspaceId, user.id, FOLLOW_UP_SKILL.name, FOLLOW_UP_SKILL);
  await publish(ctx, principal, skill.id, { approve: true, changeNote: "Dati sintetici di dimostrazione" });
  return { principal, skillId: skill.id };
}
