import { asc, eq } from "drizzle-orm";
import type { Db } from "@/infrastructure/db/client";
import { evidence } from "@/infrastructure/db/schema";
import type { EvidenceView } from "@/infrastructure/providers/ports";
import type { SkillContent } from "@/modules/anchor/schema";
import { listClaims } from "@/modules/anchor/schema";

export type EvidenceKind = typeof evidence.$inferSelect["kind"];

export interface NewEvidence {
  workspaceId: string;
  skillId: string;
  sessionId: string;
  kind: EvidenceKind;
  /** Structured, locale-independent pointer, e.g. "message:3", "frame", "document:report.pdf#2". */
  label: string;
  excerpt: string;
  assetId?: string | null;
  frameAssetId?: string | null;
  messageId?: string | null;
  timestampMs?: number | null;
}

export async function addEvidence(db: Db, rows: NewEvidence[]) {
  if (!rows.length) return [];
  return db.insert(evidence).values(rows).returning();
}

/** Short aliases (E1, E2...) keep model prompts small and prevent invented ids. */
export interface EvidenceAliases {
  toAlias: Map<string, string>;
  toId: Map<string, string>;
  views: EvidenceView[];
}

const MAX_VIEWS = 150;
const MAX_EXCERPT = 1500;

export async function buildAliases(db: Db, skillId: string): Promise<EvidenceAliases> {
  const rows = await db.select().from(evidence).where(eq(evidence.skillId, skillId)).orderBy(asc(evidence.createdAt));
  const toAlias = new Map<string, string>();
  const toId = new Map<string, string>();
  rows.forEach((row, i) => {
    toAlias.set(row.id, `E${i + 1}`);
    toId.set(`E${i + 1}`, row.id);
  });
  const views = rows
    .filter((r) => r.available && r.messageId === null && r.excerpt && ["transcript", "observation", "document"].includes(r.kind))
    .slice(-MAX_VIEWS)
    .map<EvidenceView>((r) => ({
      ref: toAlias.get(r.id)!,
      kind: r.kind,
      label: r.label,
      excerpt: (r.excerpt ?? "").slice(0, MAX_EXCERPT),
      timestampMs: r.timestampMs ?? undefined,
    }));
  return { toAlias, toId, views };
}

function mapClaimEvidence(content: SkillContent, map: (id: string) => string | undefined): SkillContent {
  const next = structuredClone(content);
  for (const { claim } of listClaims(next)) {
    claim.evidenceIds = claim.evidenceIds.map(map).filter((x): x is string => !!x);
  }
  return next;
}

export const aliasDraft = (content: SkillContent, a: EvidenceAliases) => mapClaimEvidence(content, (id) => a.toAlias.get(id));
export const resolveProposal = (content: SkillContent, a: EvidenceAliases) =>
  mapClaimEvidence(content, (alias) => a.toId.get(alias));

export async function messageEvidenceIds(db: Db, skillId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: evidence.id, messageId: evidence.messageId })
    .from(evidence)
    .where(eq(evidence.skillId, skillId));
  return new Map(rows.filter((r) => r.messageId).map((r) => [r.messageId!, r.id]));
}

/** Source deleted: keep only allowed provenance metadata and mark it unavailable. */
export async function tombstoneEvidenceForAsset(db: Db, assetIds: string[]) {
  for (const assetId of assetIds) {
    await db
      .update(evidence)
      .set({ available: false, excerpt: null })
      .where(eq(evidence.assetId, assetId));
  }
}
