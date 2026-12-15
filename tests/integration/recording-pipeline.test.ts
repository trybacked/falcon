import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evidence, processingJobs } from "@/infrastructure/db/schema";
import { drainJobs } from "@/infrastructure/worker/worker";
import { getSkill } from "@/modules/anchor/service";
import { analyzeSession } from "@/modules/falcon/analyze";
import { startTeaching } from "@/modules/falcon/interview";
import { completeUpload, createUpload, putChunk } from "@/modules/sessions/assets";
import { getSession } from "@/modules/sessions/service";
import { createTestEnv, newUser, type TestEnv } from "../helpers";

const ffmpegAvailable = spawnSync("ffmpeg", ["-version"]).status === 0;

interface FakeProvider {
  server: Server;
  url: string;
  authHeaders: string[];
  sawImages: boolean;
}

const readBody = (req: IncomingMessage) =>
  new Promise<Buffer>((resolve) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts)));
  });

/** Minimal OpenAI-compatible endpoint: vision, interview and transcription. */
async function startFakeProvider(): Promise<FakeProvider> {
  const state = { authHeaders: [] as string[], sawImages: false };
  const server = createServer(async (req, res) => {
    state.authHeaders.push(req.headers.authorization ?? "");
    const body = await readBody(req);
    res.setHeader("content-type", "application/json");
    if (req.url === "/audio/transcriptions") {
      res.end(JSON.stringify({ text: "Controllo la data", segments: [{ start: 0.5, end: 2, text: " Controllo la data di risposta" }] }));
      return;
    }
    const payload = JSON.parse(body.toString()) as { messages: { role: string; content: unknown }[] };
    const hasImages = payload.messages.some((m) => Array.isArray(m.content) && m.content.some((p: { type: string }) => p.type === "image_url"));
    state.sawImages ||= hasImages;
    const content = hasImages
      ? { observations: [{ timestampMs: 0, text: "Una schermata di prova con barre colorate." }] }
      : {
          proposal: {
            name: "Controllo data risposta",
            purpose: "Verificare la data di risposta",
            steps: [{ id: "s1", instruction: "Controlla la data di risposta", status: "inferred", evidenceIds: ["E1"] }],
          },
          reply: "Quando considera scaduta una proposta senza risposta?",
        };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }) as FakeProvider;
}

describe.skipIf(!ffmpegAvailable)("recording pipeline with an Vercel AI Gateway provider", () => {
  let fake: FakeProvider;
  let env: TestEnv;
  let dir: string;
  let video: Buffer;

  beforeAll(async () => {
    fake = await startFakeProvider();
    env = await createTestEnv({
      AI_GATEWAY_BASE_URL: fake.url,
      AI_GATEWAY_API_KEY: "test-key-123",
      AI_TRANSCRIPTION_MODEL: "whisper-test",
      EXTERNAL_PROCESSING_APPROVED: "true",
      FRAME_INTERVAL_SECONDS: "1",
    });
    dir = await mkdtemp(join(tmpdir(), "backed-video-"));
    const out = join(dir, "demo.webm");
    const made = spawnSync("ffmpeg", [
      "-y", "-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libvpx", "-b:v", "200k", "-c:a", "libvorbis", out,
    ]);
    if (made.status !== 0) throw new Error(`ffmpeg could not create the fixture: ${made.stderr.toString().slice(-400)}`);
    video = await readFile(out);
  }, 60_000);

  afterAll(async () => {
    await env.dispose();
    await rm(dir, { recursive: true, force: true });
    await new Promise((resolve) => fake.server.close(resolve));
  });

  it("extracts frames and narration as timestamped evidence and asks a grounded question", async () => {
    const { ctx } = env;
    const { principal } = await newUser(ctx, "video");
    const started = await startTeaching(ctx, principal, { goal: "Controllare la data di risposta", mode: "show" }, "it");
    expect(started.error).toBeNull();

    const created = await createUpload(ctx, principal, started.sessionId, { kind: "recording", name: "demo.webm", mimeType: "video/webm", size: video.length });
    for (let i = 0; i < created.chunkCount; i += 1) {
      await putChunk(ctx, principal, created.asset.id, i, video.subarray(i * created.chunkBytes, (i + 1) * created.chunkBytes));
    }
    await completeUpload(ctx, principal, created.asset.id);
    await analyzeSession(ctx, principal, started.sessionId, { assetId: created.asset.id });
    await drainJobs(ctx);

    const [job] = await ctx.db.select().from(processingJobs).where(eq(processingJobs.assetId, created.asset.id));
    expect(job?.status, job?.lastError ?? "").toBe("succeeded");

    const rows = await ctx.db.select().from(evidence).where(eq(evidence.assetId, created.asset.id));
    const frames = rows.filter((r) => r.kind === "observation");
    const transcript = rows.filter((r) => r.kind === "transcript");
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames.every((f) => f.timestampMs !== null && f.frameAssetId)).toBe(true);
    expect(frames.some((f) => f.excerpt?.includes("schermata di prova"))).toBe(true);
    expect(transcript[0]).toMatchObject({ timestampMs: 500, excerpt: "Controllo la data di risposta" });
    expect(fake.sawImages).toBe(true);
    expect(new Set(fake.authHeaders)).toEqual(new Set(["Bearer test-key-123"]));

    const skill = await getSkill(ctx, principal, started.skillId);
    expect(skill.draft.steps[0]).toMatchObject({ id: "s1", status: "inferred" });
    expect(skill.draft.steps[0]!.evidenceIds).toHaveLength(1);

    const view = await getSession(ctx, principal, started.sessionId);
    expect(view.messages.at(-1)).toMatchObject({ role: "assistant", provider: "gateway" });
  }, 60_000);

  it("fails a corrupt recording with a clear message and no partial evidence", async () => {
    const { ctx } = env;
    const { principal } = await newUser(ctx, "corrupt");
    const started = await startTeaching(ctx, principal, { goal: "Controllare la data", mode: "show" }, "it");
    const bogus = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64, 7)]);
    const created = await createUpload(ctx, principal, started.sessionId, { kind: "recording", name: "bad.webm", mimeType: "video/webm", size: bogus.length });
    for (let i = 0; i < created.chunkCount; i += 1) {
      await putChunk(ctx, principal, created.asset.id, i, bogus.subarray(i * created.chunkBytes, (i + 1) * created.chunkBytes));
    }
    await completeUpload(ctx, principal, created.asset.id);
    await analyzeSession(ctx, principal, started.sessionId, { assetId: created.asset.id });
    await drainJobs(ctx);
    const [job] = await ctx.db.select().from(processingJobs).where(eq(processingJobs.assetId, created.asset.id));
    expect(job?.status).toBe("failed");
    expect(job?.lastError).toBeTruthy();
    expect(await ctx.db.select().from(evidence).where(eq(evidence.assetId, created.asset.id))).toHaveLength(0);
  }, 60_000);
});
