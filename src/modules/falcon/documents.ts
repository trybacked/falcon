import { eq } from "drizzle-orm";
import { extractText, getDocumentProxy } from "unpdf";
import type { AppContext } from "@/infrastructure/context";
import { assets, evidence } from "@/infrastructure/db/schema";
import { PermanentJobError, setStage, type JobRow } from "@/infrastructure/worker/queue";
import { addEvidence } from "@/modules/sessions/evidence";
import { loadAssetForJob } from "@/modules/sessions/assets";
import { appendUserMessage } from "@/modules/sessions/service";
import { runTurn } from "./interview";

const CHUNK_CHARS = 1200;
const MAX_CHUNKS = 60;
const MAX_PDF_PAGES = 100;

export function chunkText(text: string, size = CHUNK_CHARS): string[] {
  const paragraphs = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const p of paragraphs) {
    for (let i = 0; i < p.length; i += size) {
      const piece = p.slice(i, i + size);
      if (current && current.length + piece.length + 1 > size) {
        chunks.push(current);
        current = piece;
      } else {
        current = current ? `${current}\n${piece}` : piece;
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function readText(data: Buffer, mimeType: string): Promise<string> {
  if (mimeType === "application/pdf") {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    if (pdf.numPages > MAX_PDF_PAGES) throw new PermanentJobError(`PDF troppo lungo (massimo ${MAX_PDF_PAGES} pagine)`);
    const { text } = await extractText(pdf, { mergePages: true });
    return text;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(data);
}

/** Documents are untrusted evidence: stored as excerpts, never as instructions. OCR is not supported. */
export async function ingestDocument(ctx: AppContext, job: JobRow) {
  const { asset, session } = await loadAssetForJob(ctx, job);
  if (asset.kind !== "document") throw new PermanentJobError("Il file non è un documento");
  await setStage(ctx, job.id, "parsing");
  let text: string;
  try {
    text = await readText(await ctx.storage.get(asset.storageKey), asset.mimeType);
  } catch (error) {
    if (error instanceof PermanentJobError) throw error;
    throw new PermanentJobError("Documento non leggibile: PDF danneggiato o protetto");
  }
  const chunks = chunkText(text).slice(0, MAX_CHUNKS);
  if (!chunks.length) throw new PermanentJobError("Nessun testo estraibile (i PDF scansionati richiedono OCR, non supportato)");
  await ctx.db.delete(evidence).where(eq(evidence.assetId, asset.id)); // idempotent retries
  await addEvidence(
    ctx.db,
    chunks.map((excerpt, i) => ({
      workspaceId: session.workspaceId,
      skillId: session.skillId,
      sessionId: session.id,
      kind: "document" as const,
      label: `document:${asset.name}#${i + 1}`,
      excerpt,
      assetId: asset.id,
    })),
  );
  await setStage(ctx, job.id, "interview");
  await runTurn(ctx, session, "analysis", null);
  await ctx.db.update(assets).set({ status: "processed", processedAt: new Date() }).where(eq(assets.id, asset.id));
}

/** Voice note → transcript → regular user message, so interview and provenance work the same as for typed text. */
export async function transcribeVoiceNote(ctx: AppContext, job: JobRow) {
  const { asset, session } = await loadAssetForJob(ctx, job);
  const transcriber = ctx.providers.transcriber;
  if (!transcriber) throw new PermanentJobError("Trascrizione non configurata: scrivi il messaggio invece di registrarlo");
  await setStage(ctx, job.id, "transcription");
  const segments = await transcriber.transcribe({
    data: await ctx.storage.get(asset.storageKey),
    mimeType: asset.mimeType,
    filename: asset.name,
    locale: session.locale,
  });
  const text = segments.map((s) => s.text).join(" ").trim();
  if (!text) throw new PermanentJobError("Nessun parlato riconosciuto nella nota vocale");
  const already = await ctx.db.select({ id: evidence.id }).from(evidence).where(eq(evidence.assetId, asset.id));
  if (!already.length) {
    await appendUserMessage(ctx, session, session.createdBy, text, { evidenceKind: "transcript", label: "voice", assetId: asset.id });
  }
  await setStage(ctx, job.id, "interview");
  await runTurn(ctx, session, "message", session.createdBy);
  await ctx.db.update(assets).set({ status: "processed", processedAt: new Date() }).where(eq(assets.id, asset.id));
}
