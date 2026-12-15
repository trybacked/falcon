import type { z } from "zod";
import { AppError } from "@/shared/errors";

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  transcriptionModel?: string;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
  images?: { mimeType: string; base64: string }[];
}

const TIMEOUT_MS = 120_000;

/** Minimal client for the Vercel AI Gateway (OpenAI-compatible API). Credentials come only from configuration. */
export class LlmClient {
  constructor(private readonly cfg: LlmConfig) {}

  get transcriptionModel() {
    return this.cfg.transcriptionModel;
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(`${this.cfg.baseUrl.replace(/\/$/, "")}${path}`, {
          ...init,
          headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${this.cfg.apiKey}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.ok) return response;
        if (response.status === 429 || response.status >= 500) {
          lastError = new Error(`HTTP ${response.status}`);
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          continue;
        }
        throw new AppError("provider_unavailable", `Il provider AI ha risposto con errore ${response.status}`);
      } catch (error) {
        if (error instanceof AppError) throw error;
        lastError = error;
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
    throw new AppError("provider_unavailable", "Provider AI non raggiungibile", String(lastError));
  }

  /** Requests a JSON object and validates it; one corrective retry on invalid output. */
  async completeJson<T>(schema: z.ZodType<T>, messages: LlmMessage[]): Promise<T> {
    const model = this.cfg.model;
    const wire = messages.map((m) => ({
      role: m.role,
      content: m.images?.length
        ? [
            { type: "text", text: m.content },
            ...m.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mimeType};base64,${i.base64}` } })),
          ]
        : m.content,
    }));
    let feedback = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const body = {
        model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: feedback ? [...wire, { role: "user", content: feedback }] : wire,
      };
      const response = await this.request("/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] };
      const text = payload.choices?.[0]?.message?.content ?? "";
      try {
        const parsed = schema.safeParse(JSON.parse(text));
        if (parsed.success) return parsed.data;
        feedback = `La risposta non rispetta lo schema: ${parsed.error.message}. Rispondi di nuovo solo con JSON valido.`;
      } catch {
        feedback = "La risposta non era JSON valido. Rispondi di nuovo solo con un oggetto JSON valido.";
      }
    }
    throw new AppError("provider_unavailable", "Il provider AI ha restituito una risposta non valida");
  }

  async transcribe(data: Buffer, mimeType: string, filename: string, language: string) {
    const model = this.cfg.transcriptionModel;
    if (!model) throw new AppError("provider_unavailable", "Trascrizione non configurata");
    const form = new FormData();
    form.set("model", model);
    form.set("language", language);
    form.set("response_format", "verbose_json");
    form.set("file", new Blob([new Uint8Array(data)], { type: mimeType }), filename);
    const response = await this.request("/audio/transcriptions", { method: "POST", body: form });
    return (await response.json()) as { text?: string; segments?: { start: number; end: number; text: string }[] };
  }
}
