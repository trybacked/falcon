import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { and, count, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "@/infrastructure/context";
import { apiKeys, authSessions, memberships, users, workspaces } from "@/infrastructure/db/schema";
import { AppError, conflict, forbidden, notFound } from "@/shared/errors";
import { newToken } from "@/shared/ids";

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export type Role = "owner" | "member";

export interface Principal {
  kind: "user" | "apiKey";
  userId: string | null;
  workspaceId: string;
  role: Role;
  /** API keys can only read published skills. */
  readOnly: boolean;
}

export const registerInput = z.object({
  email: z.string().trim().toLowerCase().email().max(200),
  name: z.string().trim().min(1).max(100),
  password: z.string().min(10, "La password deve avere almeno 10 caratteri").max(200),
  workspaceName: z.string().trim().min(1).max(100),
});

export const loginInput = z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1).max(200) });

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scryptAsync(password, Buffer.from(saltHex, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

async function openSession(ctx: AppContext, userId: string) {
  const token = newToken();
  const expiresAt = new Date(Date.now() + ctx.config.SESSION_TTL_DAYS * 86_400_000);
  await ctx.db.insert(authSessions).values({ userId, tokenHash: sha256(token), expiresAt });
  return { token, expiresAt };
}

export async function register(ctx: AppContext, raw: unknown) {
  const input = registerInput.parse(raw);
  const existing = await ctx.db.select({ id: users.id }).from(users).where(eq(users.email, input.email));
  if (existing.length) throw conflict("Email già registrata");
  const passwordHash = await hashPassword(input.password);
  const { user, workspaceId } = await ctx.db.transaction(async (tx) => {
    const [u] = await tx.insert(users).values({ email: input.email, name: input.name, passwordHash }).returning();
    const [w] = await tx.insert(workspaces).values({ name: input.workspaceName }).returning();
    await tx.insert(memberships).values({ userId: u!.id, workspaceId: w!.id, role: "owner" });
    return { user: u!, workspaceId: w!.id };
  });
  return { user: { id: user.id, email: user.email, name: user.name }, workspaceId, ...(await openSession(ctx, user.id)) };
}

export async function login(ctx: AppContext, raw: unknown) {
  const input = loginInput.parse(raw);
  const [user] = await ctx.db.select().from(users).where(eq(users.email, input.email));
  // Always hash to keep timing similar for unknown users.
  const ok = user ? await verifyPassword(input.password, user.passwordHash) : (await hashPassword(input.password), false);
  if (!user || !ok) throw new AppError("unauthenticated", "Credenziali non valide");
  return { user: { id: user.id, email: user.email, name: user.name }, ...(await openSession(ctx, user.id)) };
}

export async function logout(ctx: AppContext, token: string) {
  await ctx.db.delete(authSessions).where(eq(authSessions.tokenHash, sha256(token)));
}

export async function principalFromSessionToken(ctx: AppContext, token: string): Promise<Principal | null> {
  const [row] = await ctx.db
    .select({ userId: authSessions.userId, workspaceId: memberships.workspaceId, role: memberships.role })
    .from(authSessions)
    .innerJoin(memberships, eq(memberships.userId, authSessions.userId))
    .where(and(eq(authSessions.tokenHash, sha256(token)), gt(authSessions.expiresAt, new Date())))
    .orderBy(sql`(${memberships.workspaceId} = ${authSessions.activeWorkspaceId}) desc nulls last`, memberships.createdAt)
    .limit(1);
  return row ? { kind: "user", userId: row.userId, workspaceId: row.workspaceId, role: row.role, readOnly: false } : null;
}

export async function principalFromApiKey(ctx: AppContext, key: string): Promise<Principal | null> {
  const [row] = await ctx.db
    .select({ id: apiKeys.id, workspaceId: apiKeys.workspaceId })
    .from(apiKeys)
    .where(and(eq(apiKeys.keyHash, sha256(key)), isNull(apiKeys.revokedAt)));
  if (!row) return null;
  await ctx.db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, row.id));
  return { kind: "apiKey", userId: null, workspaceId: row.workspaceId, role: "member", readOnly: true };
}

export async function getProfile(ctx: AppContext, principal: Principal) {
  const [workspace] = await ctx.db.select().from(workspaces).where(eq(workspaces.id, principal.workspaceId));
  if (!workspace) throw notFound("Workspace");
  if (!principal.userId) return { user: null, workspace: { id: workspace.id, name: workspace.name }, role: principal.role };
  const [user] = await ctx.db.select().from(users).where(eq(users.id, principal.userId));
  if (!user) throw notFound("Utente");
  return {
    user: { id: user.id, email: user.email, name: user.name },
    workspace: { id: workspace.id, name: workspace.name },
    role: principal.role,
  };
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: Role;
  members: number;
}

/** Workspaces the signed-in user belongs to, oldest first. */
export async function listWorkspaces(ctx: AppContext, principal: Principal): Promise<WorkspaceSummary[]> {
  const userId = requireUser(principal);
  const memberCounts = ctx.db
    .select({ workspaceId: memberships.workspaceId, members: count().as("members") })
    .from(memberships)
    .groupBy(memberships.workspaceId)
    .as("member_counts");
  const rows = await ctx.db
    .select({ id: workspaces.id, name: workspaces.name, role: memberships.role, members: memberCounts.members })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    .innerJoin(memberCounts, eq(memberCounts.workspaceId, memberships.workspaceId))
    .where(eq(memberships.userId, userId))
    .orderBy(memberships.createdAt);
  return rows.map((r) => ({ ...r, members: Number(r.members) }));
}

/** Points the current login session at another workspace the user is a member of. */
export async function switchWorkspace(ctx: AppContext, principal: Principal, token: string, workspaceId: string) {
  const userId = requireUser(principal);
  const [membership] = await ctx.db
    .select({ workspaceId: memberships.workspaceId })
    .from(memberships)
    .where(and(eq(memberships.userId, userId), eq(memberships.workspaceId, workspaceId)));
  if (!membership) throw notFound("Workspace");
  await ctx.db.update(authSessions).set({ activeWorkspaceId: workspaceId }).where(eq(authSessions.tokenHash, sha256(token)));
}

export const createWorkspaceInput = z.object({ name: z.string().trim().min(1).max(100) });

/** Creates a workspace owned by the user and makes it the active one. */
export async function createWorkspace(ctx: AppContext, principal: Principal, token: string, raw: unknown): Promise<WorkspaceSummary> {
  const userId = requireUser(principal);
  const { name } = createWorkspaceInput.parse(raw);
  const [workspace] = await ctx.db.transaction(async (tx) => {
    const created = await tx.insert(workspaces).values({ name }).returning();
    await tx.insert(memberships).values({ userId, workspaceId: created[0]!.id, role: "owner" });
    return created;
  });
  await switchWorkspace(ctx, principal, token, workspace!.id);
  return { id: workspace!.id, name: workspace!.name, role: "owner", members: 1 };
}

export function requireOwner(principal: Principal) {
  if (principal.role !== "owner") throw forbidden("Operazione riservata al proprietario del workspace");
}

export function requireUser(principal: Principal): string {
  if (principal.kind !== "user" || principal.readOnly || !principal.userId) throw forbidden("Operazione non consentita con questa credenziale");
  return principal.userId;
}

export async function listMembers(ctx: AppContext, principal: Principal) {
  return ctx.db
    .select({ id: users.id, name: users.name, email: users.email, role: memberships.role })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.workspaceId, principal.workspaceId));
}

export async function addMember(ctx: AppContext, principal: Principal, email: string) {
  requireOwner(principal);
  const [user] = await ctx.db.select().from(users).where(eq(users.email, email.trim().toLowerCase()));
  if (!user) throw notFound("Utente registrato con questa email");
  await ctx.db.insert(memberships).values({ userId: user.id, workspaceId: principal.workspaceId, role: "member" }).onConflictDoNothing();
}

export async function createApiKey(ctx: AppContext, principal: Principal, name: string) {
  requireOwner(principal);
  const key = `bk_${newToken(24)}`;
  const [row] = await ctx.db
    .insert(apiKeys)
    .values({ workspaceId: principal.workspaceId, name: name.trim().slice(0, 80) || "Agente", prefix: key.slice(0, 8), keyHash: sha256(key), createdBy: principal.userId })
    .returning();
  return { id: row!.id, name: row!.name, prefix: row!.prefix, key };
}

export async function listApiKeys(ctx: AppContext, principal: Principal) {
  return ctx.db
    .select({ id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix, createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt })
    .from(apiKeys)
    .where(and(eq(apiKeys.workspaceId, principal.workspaceId), isNull(apiKeys.revokedAt)));
}

export async function revokeApiKey(ctx: AppContext, principal: Principal, id: string) {
  requireOwner(principal);
  const rows = await ctx.db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, id), eq(apiKeys.workspaceId, principal.workspaceId), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  if (!rows.length) throw notFound("Chiave API");
}
