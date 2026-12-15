import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assets, evidence, processingJobs } from "@/infrastructure/db/schema";
import { cleanupExpiredRecordings } from "@/infrastructure/worker/retention";
import { drainJobs } from "@/infrastructure/worker/worker";
import { getSkill } from "@/modules/anchor/service";
import type { Principal } from "@/modules/auth/service";
import { analyzeSession } from "@/modules/falcon/analyze";
import { startTeaching } from "@/modules/falcon/interview";
import { completeUpload, createUpload, deleteAsset, openAssetContent, putChunk, uploadStatus } from "@/modules/sessions/assets";
import { createTestEnv, newUser, type TestEnv } from "../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.dispose());

async function teachingSession(label: string) {
  const { principal } = await newUser(env.ctx, label);
  const started = await startTeaching(env.ctx, principal, { goal: "Preparare un follow-up", mode: "explain" }, "it");
  return { principal, sessionId: started.sessionId, skillId: started.skillId };
}

/** Uploads `data` in chunks of `chunkBytes`, optionally skipping chunks to simulate an interruption. */
async function upload(principal: Principal, sessionId: string, data: Buffer, meta: { kind: "document" | "recording"; name: string; mimeType: string }, skip: number[] = []) {
  const created = await createUpload(env.ctx, principal, sessionId, { ...meta, size: data.length });
  for (let i = 0; i < created.chunkCount; i += 1) {
    if (skip.includes(i)) continue;
    await putChunk(env.ctx, principal, created.asset.id, i, data.subarray(i * created.chunkBytes, (i + 1) * created.chunkBytes));
  }
  return created;
}

const paragraph = "Quando una proposta resta senza risposta per più di 7 giorni preparo un sollecito cordiale.";
// Larger than two 1 KB test chunks.
const text = Buffer.from(Array.from({ length: 30 }, () => paragraph).join("\n\n"));

describe("chunked uploads", () => {
  it("resumes an interrupted upload and serves the stored file", async () => {
    const { principal, sessionId } = await teachingSession("resume");
    const created = await upload(principal, sessionId, text, { kind: "document", name: "nota.txt", mimeType: "text/plain" }, [1]);
    expect(created.chunkCount).toBeGreaterThan(1);

    await expect(completeUpload(env.ctx, principal, created.asset.id)).rejects.toMatchObject({ code: "conflict" });
    const status = await uploadStatus(env.ctx, principal, created.asset.id);
    expect(status.received).not.toContain(1);

    await putChunk(env.ctx, principal, created.asset.id, 1, text.subarray(created.chunkBytes, 2 * created.chunkBytes));
    const ready = await completeUpload(env.ctx, principal, created.asset.id);
    expect(ready.status).toBe("ready");
    expect((await completeUpload(env.ctx, principal, created.asset.id)).status).toBe("ready"); // idempotent

    const content = await openAssetContent(env.ctx, principal, created.asset.id, "bytes=0-4");
    expect(content.range).toEqual({ start: 0, end: 4 });
  });

  it("rejects declared types that content sniffing contradicts, and unsupported types", async () => {
    const { principal, sessionId } = await teachingSession("sniff");
    const fake = await upload(principal, sessionId, Buffer.from("not really a video at all"), { kind: "recording", name: "x.webm", mimeType: "video/webm" });
    await expect(completeUpload(env.ctx, principal, fake.asset.id)).rejects.toMatchObject({ code: "unsupported_media_type" });
    expect(await env.ctx.db.select().from(assets).where(eq(assets.id, fake.asset.id))).toHaveLength(0);

    await expect(
      createUpload(env.ctx, principal, sessionId, { kind: "document", name: "a.exe", mimeType: "application/x-msdownload", size: 10 }),
    ).rejects.toMatchObject({ code: "unsupported_media_type" });
  });

  it("denies access to another workspace's files", async () => {
    const owner = await teachingSession("files-owner");
    const created = await upload(owner.principal, owner.sessionId, text, { kind: "document", name: "n.txt", mimeType: "text/plain" });
    await completeUpload(env.ctx, owner.principal, created.asset.id);
    const intruder = (await newUser(env.ctx, "files-intruder")).principal;
    await expect(openAssetContent(env.ctx, intruder, created.asset.id, null)).rejects.toMatchObject({ code: "not_found" });
    await expect(deleteAsset(env.ctx, intruder, created.asset.id)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("document pipeline and deletion", () => {
  it("ingests a document into evidence, then keeps tombstones after deletion", async () => {
    const { principal, sessionId, skillId } = await teachingSession("doc");
    const created = await upload(principal, sessionId, text, { kind: "document", name: "procedura.txt", mimeType: "text/plain" });
    await completeUpload(env.ctx, principal, created.asset.id);
    await analyzeSession(env.ctx, principal, sessionId, { assetId: created.asset.id });
    await drainJobs(env.ctx);

    const rows = await env.ctx.db.select().from(evidence).where(eq(evidence.assetId, created.asset.id));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.kind === "document" && r.available && r.excerpt)).toBe(true);

    await deleteAsset(env.ctx, principal, created.asset.id);
    const after = await env.ctx.db.select().from(evidence).where(eq(evidence.skillId, skillId));
    const tombstones = after.filter((r) => r.kind === "document");
    expect(tombstones.length).toBe(rows.length);
    expect(tombstones.every((r) => !r.available && r.excerpt === null)).toBe(true);
    const skill = await getSkill(env.ctx, principal, skillId);
    expect(skill.evidence.filter((e) => e.kind === "document").every((e) => !e.available)).toBe(true);
  });

  it("fails an unreadable document permanently with a clear, retry-able state", async () => {
    const { principal, sessionId } = await teachingSession("badpdf");
    const created = await upload(principal, sessionId, Buffer.from("%PDF-1.4 definitely broken"), { kind: "document", name: "rotto.pdf", mimeType: "application/pdf" });
    await completeUpload(env.ctx, principal, created.asset.id);
    await analyzeSession(env.ctx, principal, sessionId, { assetId: created.asset.id });
    await drainJobs(env.ctx);
    const [job] = await env.ctx.db.select().from(processingJobs).where(eq(processingJobs.assetId, created.asset.id));
    expect(job?.status).toBe("failed");
    expect(job?.lastError).toMatch(/non leggibile/);
  });
});

describe("retention", () => {
  it("deletes processed recordings older than the retention window and keeps recent ones", async () => {
    const { principal, sessionId } = await teachingSession("retention");
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32)]);
    const old = await upload(principal, sessionId, webm, { kind: "recording", name: "old.webm", mimeType: "video/webm" });
    const fresh = await upload(principal, sessionId, webm, { kind: "recording", name: "fresh.webm", mimeType: "video/webm" });
    await completeUpload(env.ctx, principal, old.asset.id);
    await completeUpload(env.ctx, principal, fresh.asset.id);
    const day = 86_400_000;
    await env.ctx.db.update(assets).set({ processedAt: new Date(Date.now() - 8 * day) }).where(eq(assets.id, old.asset.id));
    await env.ctx.db.update(assets).set({ processedAt: new Date(Date.now() - 1 * day) }).where(eq(assets.id, fresh.asset.id));

    expect(await cleanupExpiredRecordings(env.ctx)).toBe(1);
    expect(await env.ctx.db.select().from(assets).where(eq(assets.id, old.asset.id))).toHaveLength(0);
    expect(await env.ctx.db.select().from(assets).where(eq(assets.id, fresh.asset.id))).toHaveLength(1);
  });
});
