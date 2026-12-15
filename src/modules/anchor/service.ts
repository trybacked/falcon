import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "@/infrastructure/context";
import type { Db } from "@/infrastructure/db/client";
import { evidence, skillConflicts, skillDraftRevisions, skills, skillVersions, teachingSessions } from "@/infrastructure/db/schema";
import type { Principal } from "@/modules/auth/service";
import { requireUser } from "@/modules/auth/service";
import { AppError, conflict, notFound } from "@/shared/errors";
import { applyConflictResolution, claimSignature, mergeProposal, type ClaimSection, type ProposedConflict } from "./merge";
import {
  collectEvidenceIds,
  countByStatus,
  emptySkillContent,
  listClaims,
  parseSkillContent,
  skillContent,
  type SkillContent,
} from "./schema";
import { sanitizeSkillContentForSave } from "./sanitize";

export type SkillStatus = "draft" | "review" | "published" | "archived";
type Revisionsource = "created" | "edit" | "interview" | "analysis" | "conflict" | "correction";

export const contentHash = (content: SkillContent) => createHash("sha256").update(JSON.stringify(content)).digest("hex");

export function deriveStatus(
  skill: { latestVersion: number; draftRevision: number; publishedDraftRevision: number | null; archivedAt?: Date | null },
  openConflicts: number,
): SkillStatus {
  if (skill.archivedAt) return "archived";
  if (skill.latestVersion === 0) return "draft";
  return skill.publishedDraftRevision === skill.draftRevision && openConflicts === 0 ? "published" : "review";
}

export async function loadSkillRow(db: Db, workspaceId: string, id: string) {
  const [row] = await db.select().from(skills).where(and(eq(skills.id, id), eq(skills.workspaceId, workspaceId)));
  if (!row) throw notFound("Competenza");
  return row;
}

async function openConflictCount(db: Db, skillId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(skillConflicts)
    .where(and(eq(skillConflicts.skillId, skillId), eq(skillConflicts.status, "open")));
  return row?.n ?? 0;
}

export async function createSkill(ctx: AppContext, workspaceId: string, userId: string, name: string, seed?: SkillContent) {
  const content = seed ?? emptySkillContent(name);
  const [row] = await ctx.db
    .insert(skills)
    .values({ workspaceId, name, draft: content, createdBy: userId })
    .returning();
  await ctx.db.insert(skillDraftRevisions).values({ skillId: row!.id, revision: 1, content, source: "created", actorUserId: userId });
  return row!;
}

export async function listSkills(ctx: AppContext, principal: Principal, opts: { publishedOnly?: boolean } = {}) {
  const rows = await ctx.db.select().from(skills).where(eq(skills.workspaceId, principal.workspaceId)).orderBy(desc(skills.updatedAt));
  const open = await ctx.db
    .select({ skillId: skillConflicts.skillId, n: sql<number>`count(*)::int` })
    .from(skillConflicts)
    .innerJoin(skills, eq(skills.id, skillConflicts.skillId))
    .where(and(eq(skills.workspaceId, principal.workspaceId), eq(skillConflicts.status, "open")))
    .groupBy(skillConflicts.skillId);
  const openBy = new Map(open.map((o) => [o.skillId, o.n]));
  const counts = await ctx.db
    .select({ skillId: teachingSessions.skillId, n: sql<number>`count(*)::int` })
    .from(teachingSessions)
    .where(eq(teachingSessions.workspaceId, principal.workspaceId))
    .groupBy(teachingSessions.skillId);
  const sessionsBy = new Map(counts.map((c) => [c.skillId, c.n]));
  return rows
    .filter((r) => !opts.publishedOnly || (r.latestVersion > 0 && !r.archivedAt))
    .map((r) => ({
      id: r.id,
      name: r.name || "Untitled",
      description: parseSkillContent(r.draft).purpose,
      updatedAt: r.updatedAt,
      latestVersion: r.latestVersion,
      sessionCount: sessionsBy.get(r.id) ?? 0,
      status: deriveStatus(r, openBy.get(r.id) ?? 0),
    }));
}

/** Archiving hides a skill from agents and from the default library; nothing is deleted and it can be restored. */
export async function setArchived(ctx: AppContext, principal: Principal, id: string, archived: boolean) {
  requireUser(principal);
  await loadSkillRow(ctx.db, principal.workspaceId, id);
  await ctx.db.update(skills).set({ archivedAt: archived ? new Date() : null }).where(eq(skills.id, id));
  return { archived };
}

const evidenceSelect = {
  id: evidence.id,
  kind: evidence.kind,
  label: evidence.label,
  excerpt: evidence.excerpt,
  timestampMs: evidence.timestampMs,
  available: evidence.available,
  sessionId: evidence.sessionId,
  assetId: evidence.assetId,
  frameAssetId: evidence.frameAssetId,
};

export async function evidenceByIds(db: Db, workspaceId: string, ids: string[]) {
  if (!ids.length) return [];
  return db
    .select(evidenceSelect)
    .from(evidence)
    .where(and(eq(evidence.workspaceId, workspaceId), inArray(evidence.id, ids)));
}

export async function getSkill(ctx: AppContext, principal: Principal, id: string) {
  const row = await loadSkillRow(ctx.db, principal.workspaceId, id);
  const conflicts = await ctx.db
    .select()
    .from(skillConflicts)
    .where(and(eq(skillConflicts.skillId, id), eq(skillConflicts.status, "open")))
    .orderBy(asc(skillConflicts.createdAt));
  const versions = await ctx.db
    .select({ version: skillVersions.version, approvedAt: skillVersions.approvedAt, approvedBy: skillVersions.approvedBy, changeNote: skillVersions.changeNote })
    .from(skillVersions)
    .where(eq(skillVersions.skillId, id))
    .orderBy(desc(skillVersions.version));
  const draft = parseSkillContent(row.draft);
  const [published] =
    row.latestVersion > 0
      ? await ctx.db
          .select()
          .from(skillVersions)
          .where(and(eq(skillVersions.skillId, id), eq(skillVersions.version, row.latestVersion)))
      : [];
  const evidenceRows = await evidenceByIds(ctx.db, principal.workspaceId, collectEvidenceIds(draft));
  const sessions = await ctx.db
    .select({ id: teachingSessions.id, title: teachingSessions.title, mode: teachingSessions.mode, kind: teachingSessions.kind, createdAt: teachingSessions.createdAt })
    .from(teachingSessions)
    .where(eq(teachingSessions.skillId, id))
    .orderBy(desc(teachingSessions.createdAt));
  return {
    id: row.id,
    name: row.name,
    status: deriveStatus(row, conflicts.length),
    updatedAt: row.updatedAt,
    sessions,
    draft,
    published: published ? parseSkillContent(published.content) : null,
    draftRevision: row.draftRevision,
    latestVersion: row.latestVersion,
    counts: countByStatus(draft),
    conflicts,
    versions,
    evidence: evidenceRows.map((e) => ({ ...e, excerpt: e.available ? e.excerpt : null })),
  };
}

export async function getVersion(ctx: AppContext, principal: Principal, skillId: string, version: number) {
  const skill = await loadSkillRow(ctx.db, principal.workspaceId, skillId);
  const [row] = await ctx.db
    .select()
    .from(skillVersions)
    .where(and(eq(skillVersions.skillId, skillId), eq(skillVersions.version, version)));
  if (!row) throw notFound("Versione");
  return { skill, version: row, content: parseSkillContent(row.content) };
}

export async function history(ctx: AppContext, principal: Principal, skillId: string) {
  await loadSkillRow(ctx.db, principal.workspaceId, skillId);
  const revisions = await ctx.db
    .select({ revision: skillDraftRevisions.revision, source: skillDraftRevisions.source, actorUserId: skillDraftRevisions.actorUserId, createdAt: skillDraftRevisions.createdAt })
    .from(skillDraftRevisions)
    .where(eq(skillDraftRevisions.skillId, skillId))
    .orderBy(desc(skillDraftRevisions.revision));
  return { revisions };
}

/** Writes a new draft revision. Callers must hold the row lock (inside a transaction). */
async function commitDraft(
  tx: Db,
  skill: { id: string; draftRevision: number },
  content: SkillContent,
  source: Revisionsource,
  actor: { userId?: string | null; sessionId?: string | null },
) {
  const revision = skill.draftRevision + 1;
  await tx
    .update(skills)
    .set({ draft: content, draftRevision: revision, name: content.name || "Senza titolo", updatedAt: new Date() })
    .where(eq(skills.id, skill.id));
  await tx.insert(skillDraftRevisions).values({
    skillId: skill.id,
    revision,
    content,
    source,
    actorUserId: actor.userId ?? null,
    sessionId: actor.sessionId ?? null,
  });
  return revision;
}

async function lockSkill(tx: Db, id: string) {
  const [row] = await tx.select().from(skills).where(eq(skills.id, id)).for("update");
  if (!row) throw notFound("Competenza");
  return row;
}

const updateInput = z.object({ content: skillContent, baseRevision: z.number().int().positive() });

/** Direct user edit. Changed claims are attributed to the user; unknown evidence ids are dropped. */
export async function updateDraft(ctx: AppContext, principal: Principal, id: string, raw: unknown) {
  const userId = requireUser(principal);
  const input = updateInput.parse(raw);
  const content = sanitizeSkillContentForSave(input.content);
  await loadSkillRow(ctx.db, principal.workspaceId, id);
  return ctx.db.transaction(async (tx) => {
    const row = await lockSkill(tx, id);
    if (row.draftRevision !== input.baseRevision) {
      throw conflict("La bozza è stata modificata altrove. Ricarica prima di salvare.", { currentRevision: row.draftRevision });
    }
    const previous = parseSkillContent(row.draft);
    const known = new Set(
      (await evidenceByIds(tx, principal.workspaceId, collectEvidenceIds(content))).map((e) => e.id),
    );
    const at = new Date().toISOString();
    const before = new Map(listClaims(previous).map(({ section, claim }) => [`${section}:${claim.id}`, claimSignature(section, claim)]));
    const next = structuredClone(content);
    for (const { section, claim } of listClaims(next)) {
      claim.evidenceIds = claim.evidenceIds.filter((e) => known.has(e));
      const prior = before.get(`${section}:${claim.id}`);
      if (prior !== claimSignature(section, claim)) claim.editedBy = { userId, at };
    }
    const revision = await commitDraft(tx, row, next, "edit", { userId });
    return { draft: next, draftRevision: revision };
  });
}

/**
 * Applies a model proposal to the draft, never overwriting confirmed claims. Disagreements become
 * conflicts to resolve; identical open/resolved conflicts are not duplicated.
 */
export async function applyProposal(
  ctx: AppContext,
  skillId: string,
  proposal: SkillContent,
  opts: { source: "interview" | "analysis" | "correction"; sessionId: string; userId?: string | null; allowedEvidenceIds: Set<string> },
) {
  return ctx.db.transaction(async (tx) => {
    const row = await lockSkill(tx, skillId);
    const current = parseSkillContent(row.draft);
    const merged = mergeProposal(current, proposal, opts.allowedEvidenceIds);
    const created = await recordConflicts(tx, skillId, opts.sessionId, merged.conflicts);
    let revision = row.draftRevision;
    if (merged.changed) revision = await commitDraft(tx, row, merged.content, opts.source, { userId: opts.userId, sessionId: opts.sessionId });
    return { draft: merged.content, draftRevision: revision, newConflicts: created };
  });
}

async function recordConflicts(tx: Db, skillId: string, sessionId: string, conflicts: ProposedConflict[]) {
  let created = 0;
  if (!conflicts.length) return created;
  const existing = await tx.select().from(skillConflicts).where(eq(skillConflicts.skillId, skillId));
  for (const c of conflicts) {
    const signature = claimSignature(c.section, c.proposed);
    const duplicate = existing.some(
      (e) => e.section === c.section && e.itemId === c.itemId && claimSignature(c.section, e.proposed as never) === signature,
    );
    if (duplicate) continue;
    await tx.insert(skillConflicts).values({
      skillId,
      sessionId,
      section: c.section,
      itemId: c.itemId,
      existing: c.existing as Record<string, unknown>,
      proposed: c.proposed as Record<string, unknown>,
    });
    created += 1;
  }
  return created;
}

const resolveInput = z.object({ resolution: z.enum(["keep", "replace"]) });

export async function resolveConflict(ctx: AppContext, principal: Principal, skillId: string, conflictId: string, raw: unknown) {
  const userId = requireUser(principal);
  const { resolution } = resolveInput.parse(raw);
  await loadSkillRow(ctx.db, principal.workspaceId, skillId);
  return ctx.db.transaction(async (tx) => {
    const skill = await lockSkill(tx, skillId);
    const [c] = await tx
      .select()
      .from(skillConflicts)
      .where(and(eq(skillConflicts.id, conflictId), eq(skillConflicts.skillId, skillId)))
      .for("update");
    if (!c) throw notFound("Conflitto");
    if (c.status === "resolved") throw conflict("Conflitto già risolto");
    if (resolution === "replace") {
      const next = applyConflictResolution(
        parseSkillContent(skill.draft),
        { section: c.section as ClaimSection, itemId: c.itemId, proposed: c.proposed as never },
        { userId, at: new Date().toISOString() },
      );
      await commitDraft(tx, skill, next, "conflict", { userId, sessionId: c.sessionId });
    }
    await tx
      .update(skillConflicts)
      .set({ status: "resolved", resolution, resolvedBy: userId, resolvedAt: new Date() })
      .where(eq(skillConflicts.id, conflictId));
    return { resolved: true };
  });
}

export function validateForPublish(content: SkillContent) {
  if (!content.name.trim()) throw new AppError("validation_failed", "La competenza deve avere un nome");
  if (!content.purpose.trim()) throw new AppError("validation_failed", "Indica l'obiettivo della competenza prima di pubblicare");
  if (content.steps.length + content.rules.length === 0) {
    throw new AppError("validation_failed", "Servono almeno un passo o una regola per pubblicare");
  }
}

const publishInput = z.object({ approve: z.literal(true), changeNote: z.string().max(500).optional() });

/** Publishing snapshots the draft as a new immutable version. Repeating it on an unchanged draft is a no-op. */
export async function publish(ctx: AppContext, principal: Principal, skillId: string, raw: unknown) {
  const userId = requireUser(principal);
  const input = publishInput.safeParse(raw);
  if (!input.success) throw new AppError("validation_failed", "Serve l'approvazione esplicita per pubblicare");
  await loadSkillRow(ctx.db, principal.workspaceId, skillId);
  return ctx.db.transaction(async (tx) => {
    const row = await lockSkill(tx, skillId);
    if ((await openConflictCount(tx, skillId)) > 0) {
      throw conflict("Risolvi i conflitti tra regole prima di pubblicare");
    }
    const content = parseSkillContent(row.draft);
    validateForPublish(content);
    const hash = contentHash(content);
    if (row.latestVersion > 0) {
      const [latest] = await tx
        .select()
        .from(skillVersions)
        .where(and(eq(skillVersions.skillId, skillId), eq(skillVersions.version, row.latestVersion)));
      if (latest?.contentHash === hash) {
        await tx.update(skills).set({ publishedDraftRevision: row.draftRevision }).where(eq(skills.id, skillId));
        return { version: latest.version, created: false };
      }
    }
    const version = row.latestVersion + 1;
    await tx.insert(skillVersions).values({
      skillId,
      version,
      content,
      contentHash: hash,
      approvedBy: userId,
      changeNote: input.data.changeNote,
    });
    await tx.update(skills).set({ latestVersion: version, publishedDraftRevision: row.draftRevision, updatedAt: new Date() }).where(eq(skills.id, skillId));
    return { version, created: true };
  });
}

export async function deleteSkill(ctx: AppContext, principal: Principal, skillId: string) {
  requireUser(principal);
  await loadSkillRow(ctx.db, principal.workspaceId, skillId);
  await ctx.db.delete(skills).where(eq(skills.id, skillId));
  await ctx.storage.deletePrefix(`${principal.workspaceId}/${skillId}`);
}
