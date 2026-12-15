import { eq } from "drizzle-orm";
import type { AppContext } from "@/infrastructure/context";
import { memberships, users, workspaces } from "@/infrastructure/db/schema";
import type { Principal } from "./service";

/** The single local owner of the archive. No password: it is never used to sign in. */
export const LOCAL_USER_EMAIL = "local@falcon.invalid";
const UNUSABLE_PASSWORD_HASH = "!";

const principalOf = (userId: string, workspaceId: string): Principal => ({
  kind: "user",
  userId,
  workspaceId,
  role: "owner",
  readOnly: false,
});

async function findLocalUser(ctx: AppContext) {
  const [user] = await ctx.db.select().from(users).where(eq(users.email, LOCAL_USER_EMAIL));
  return user ?? null;
}

async function insertWorkspace(ctx: AppContext, userId: string, name: string) {
  return ctx.db.transaction(async (tx) => {
    const [workspace] = await tx.insert(workspaces).values({ name }).returning();
    await tx.insert(memberships).values({ userId, workspaceId: workspace!.id, role: "owner" });
    return workspace!;
  });
}

/** Creates the local user and its first workspace. Idempotent. */
export async function ensureLocalProfile(ctx: AppContext, input: { name: string; workspaceName: string }): Promise<Principal> {
  const existing = await findLocalUser(ctx);
  if (existing) return (await resolveLocalPrincipal(ctx))!;
  const [user] = await ctx.db
    .insert(users)
    .values({ email: LOCAL_USER_EMAIL, name: input.name, passwordHash: UNUSABLE_PASSWORD_HASH })
    .returning();
  const workspace = await insertWorkspace(ctx, user!.id, input.workspaceName);
  return principalOf(user!.id, workspace.id);
}

/** The local principal on `preferredWorkspaceId`, or on the oldest workspace. Null before `falcon init`. */
export async function resolveLocalPrincipal(ctx: AppContext, preferredWorkspaceId?: string | null): Promise<Principal | null> {
  const user = await findLocalUser(ctx);
  if (!user) return null;
  const rows = await ctx.db.select({ workspaceId: memberships.workspaceId }).from(memberships).where(eq(memberships.userId, user.id)).orderBy(memberships.createdAt);
  const chosen = rows.find((r) => r.workspaceId === preferredWorkspaceId) ?? rows[0];
  return chosen ? principalOf(user.id, chosen.workspaceId) : null;
}

export async function createLocalWorkspace(ctx: AppContext, principal: Principal, name: string): Promise<Principal> {
  const workspace = await insertWorkspace(ctx, principal.userId!, name.trim());
  return principalOf(principal.userId!, workspace.id);
}
