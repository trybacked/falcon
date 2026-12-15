import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "@/infrastructure/context";
import { assets, evidence, processingJobs } from "@/infrastructure/db/schema";
import type { Principal } from "@/modules/auth/service";
import { requireUser } from "@/modules/auth/service";
import { AppError, badRequest, conflict, notFound } from "@/shared/errors";
import { loadSession, type SessionRow } from "./service";

export type AssetKind = "recording" | "document" | "voice_note";
export type AssetRow = typeof assets.$inferSelect;

interface KindRule {
  mimes: string[];
  maxBytes: (ctx: AppContext) => number;
  /** Magic-byte sniffing: the declared type is never trusted alone. */
  sniff: (head: Buffer) => boolean;
}

const isWebmOrMatroska = (h: Buffer) => h.length > 4 && h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3;
const isMp4 = (h: Buffer) => h.length > 12 && h.subarray(4, 8).toString("latin1") === "ftyp";
const isOgg = (h: Buffer) => h.subarray(0, 4).toString("latin1") === "OggS";
const isWav = (h: Buffer) => h.subarray(0, 4).toString("latin1") === "RIFF";
const isMp3 = (h: Buffer) => h.subarray(0, 3).toString("latin1") === "ID3" || (h[0] === 0xff && ((h[1] ?? 0) & 0xe0) === 0xe0);
const isPdf = (h: Buffer) => h.subarray(0, 5).toString("latin1") === "%PDF-";
const isText = (h: Buffer) => !h.includes(0);

const RULES: Record<AssetKind, KindRule> = {
  recording: {
    mimes: ["video/webm", "video/mp4", "video/x-matroska"],
    maxBytes: (c) => c.config.maxUploadBytes,
    sniff: (h) => isWebmOrMatroska(h) || isMp4(h),
  },
  document: {
    mimes: ["text/plain", "text/markdown", "application/pdf"],
    maxBytes: () => 10 * 1024 * 1024,
    sniff: (h) => isPdf(h) || isText(h),
  },
  voice_note: {
    mimes: ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "video/webm"],
    maxBytes: () => 25 * 1024 * 1024,
    sniff: (h) => isWebmOrMatroska(h) || isMp4(h) || isOgg(h) || isWav(h) || isMp3(h),
  },
};

export const createUploadInput = z.object({
  kind: z.enum(["recording", "document", "voice_note"]),
  name: z.string().min(1).max(255),
  mimeType: z.string().min(3).max(100),
  size: z.number().int().positive(),
});

export function sanitizeFilename(name: string): string {
  const base = basename(name.replace(/\\/g, "/")).replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "").trim();
  return (base || "file").slice(0, 100);
}

const baseMime = (m: string) => m.split(";")[0]!.trim().toLowerCase();

export const assetPrefix = (s: SessionRow, assetId: string) => `${s.workspaceId}/${s.skillId}/${s.id}/${assetId}`;
export const originalKey = (s: SessionRow, assetId: string) => `${assetPrefix(s, assetId)}/original`;
const chunkKey = (s: SessionRow, assetId: string, i: number) => `${assetPrefix(s, assetId)}/chunks/${i}`;

async function loadAsset(ctx: AppContext, principal: Principal, id: string) {
  const [asset] = await ctx.db
    .select()
    .from(assets)
    .where(and(eq(assets.id, id), eq(assets.workspaceId, principal.workspaceId)));
  if (!asset) throw notFound("File");
  const session = await loadSession(ctx.db, principal.workspaceId, asset.sessionId);
  return { asset, session };
}

export { loadAsset };

/** Worker-side lookup: jobs already carry workspace ownership. */
export async function loadAssetForJob(ctx: AppContext, job: { assetId: string | null; workspaceId: string }) {
  if (!job.assetId) throw new AppError("not_found", "Job senza file");
  const [asset] = await ctx.db
    .select()
    .from(assets)
    .where(and(eq(assets.id, job.assetId), eq(assets.workspaceId, job.workspaceId)));
  if (!asset) throw new AppError("not_found", "File non più disponibile");
  const session = await loadSession(ctx.db, job.workspaceId, asset.sessionId);
  return { asset, session };
}

export async function createUpload(ctx: AppContext, principal: Principal, sessionId: string, raw: unknown) {
  const userId = requireUser(principal);
  const input = createUploadInput.parse(raw);
  const session = await loadSession(ctx.db, principal.workspaceId, sessionId);
  const rule = RULES[input.kind];
  const mime = baseMime(input.mimeType);
  if (!rule.mimes.includes(mime)) {
    throw new AppError("unsupported_media_type", `Tipo di file non supportato per ${input.kind}: ${mime}`);
  }
  if (input.size > rule.maxBytes(ctx)) throw new AppError("payload_too_large", "File troppo grande");
  const id = randomUUID();
  const chunkCount = Math.max(1, Math.ceil(input.size / ctx.config.chunkBytes));
  const [asset] = await ctx.db
    .insert(assets)
    .values({
      id,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      kind: input.kind,
      name: sanitizeFilename(input.name),
      mimeType: mime,
      expectedSize: input.size,
      chunkCount,
      storageKey: originalKey(session, id),
      createdBy: userId,
    })
    .returning();
  return { asset: asset!, chunkBytes: ctx.config.chunkBytes, chunkCount };
}

/** Which chunks are already stored: lets an interrupted upload resume instead of restarting. */
export async function uploadStatus(ctx: AppContext, principal: Principal, assetId: string) {
  const { asset, session } = await loadAsset(ctx, principal, assetId);
  const received: number[] = [];
  if (asset.status === "uploading") {
    for (let i = 0; i < asset.chunkCount; i += 1) {
      if ((await ctx.storage.size(chunkKey(session, asset.id, i))) !== null) received.push(i);
    }
  }
  return { asset, received, chunkCount: asset.chunkCount, chunkBytes: ctx.config.chunkBytes };
}

export async function putChunk(ctx: AppContext, principal: Principal, assetId: string, index: number, body: Buffer) {
  requireUser(principal);
  const { asset, session } = await loadAsset(ctx, principal, assetId);
  if (asset.status !== "uploading") throw conflict("Caricamento già completato");
  if (!Number.isInteger(index) || index < 0 || index >= asset.chunkCount) throw badRequest("Indice del blocco non valido");
  const isLast = index === asset.chunkCount - 1;
  const expected = isLast ? asset.expectedSize - ctx.config.chunkBytes * (asset.chunkCount - 1) : ctx.config.chunkBytes;
  if (body.length !== expected) throw badRequest(`Dimensione del blocco non valida (attesi ${expected} byte)`);
  await ctx.storage.put(chunkKey(session, asset.id, index), body);
  return { received: index };
}

export async function completeUpload(ctx: AppContext, principal: Principal, assetId: string) {
  requireUser(principal);
  const { asset, session } = await loadAsset(ctx, principal, assetId);
  if (asset.status !== "uploading") return asset; // idempotent
  const keys = Array.from({ length: asset.chunkCount }, (_, i) => chunkKey(session, asset.id, i));
  for (const key of keys) {
    if ((await ctx.storage.size(key)) === null) throw conflict("Caricamento incompleto: mancano dei blocchi", { resumable: true });
  }
  const size = await ctx.storage.concat(keys, asset.storageKey);
  await ctx.storage.deletePrefix(`${assetPrefix(session, asset.id)}/chunks`);
  const reject = async (message: string, code: "bad_request" | "unsupported_media_type") => {
    await ctx.storage.delete(asset.storageKey);
    await ctx.db.delete(assets).where(eq(assets.id, asset.id));
    throw new AppError(code, message);
  };
  if (size !== asset.expectedSize) return reject("Dimensione del file non corrispondente", "bad_request");
  const stream = ctx.storage.stream(asset.storageKey, { start: 0, end: 63 });
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  if (!RULES[asset.kind as AssetKind].sniff(Buffer.concat(chunks))) {
    return reject("Il contenuto del file non corrisponde al tipo dichiarato", "unsupported_media_type");
  }
  const [ready] = await ctx.db.update(assets).set({ status: "ready", sizeBytes: size }).where(eq(assets.id, asset.id)).returning();
  return ready!;
}

/** Removes the file and its derived frames; evidence stays as an "unavailable" provenance record. */
export async function deleteAsset(ctx: AppContext, principal: Principal, assetId: string) {
  requireUser(principal);
  const { asset, session } = await loadAsset(ctx, principal, assetId);
  await purgeAsset(ctx, session, asset);
}

export async function purgeAsset(ctx: AppContext, session: SessionRow, asset: AssetRow) {
  const children = await ctx.db.select({ id: assets.id }).from(assets).where(eq(assets.parentAssetId, asset.id));
  const ids = [asset.id, ...children.map((c) => c.id)];
  for (const id of ids) {
    await ctx.db.update(evidence).set({ available: false, excerpt: null }).where(eq(evidence.assetId, id));
    await ctx.db.update(evidence).set({ frameAssetId: null }).where(eq(evidence.frameAssetId, id));
  }
  await ctx.db.delete(processingJobs).where(eq(processingJobs.assetId, asset.id));
  await ctx.db.delete(assets).where(eq(assets.parentAssetId, asset.id));
  await ctx.db.delete(assets).where(eq(assets.id, asset.id));
  await ctx.storage.deletePrefix(assetPrefix(session, asset.id));
}

export async function openAssetContent(ctx: AppContext, principal: Principal, assetId: string, rangeHeader: string | null) {
  const { asset } = await loadAsset(ctx, principal, assetId);
  if (asset.status === "uploading") throw notFound("File");
  const total = await ctx.storage.size(asset.storageKey);
  if (total === null) throw notFound("File");
  let range: { start: number; end: number } | undefined;
  const match = rangeHeader?.match(/^bytes=(\d*)-(\d*)$/);
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    if (start > end || start >= total) throw new AppError("bad_request", "Intervallo non valido");
    range = { start, end };
  }
  return { asset, total, range, stream: ctx.storage.stream(asset.storageKey, range) };
}
