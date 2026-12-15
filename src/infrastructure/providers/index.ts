import type { AppConfig } from "../config";
import { AppError } from "@/shared/errors";
import { LlmClient } from "./llm/client";
import { LlmFrameAnalyzer, LlmInterviewModel, LlmSkillRunner, LlmTranscriber } from "./llm/models";
import type { FrameAnalyzer, InterviewModel, Providers, SkillRunnerModel } from "./ports";

/** Fails every call with a clear, user-facing reason. Never fakes a model response. */
function unavailable(code: "provider_not_approved" | "provider_unavailable", message: string): Providers {
  const fail = async (): Promise<never> => {
    throw new AppError(code, message);
  };
  const interview: InterviewModel = { turn: fail };
  const runner: SkillRunnerModel = { run: fail, extractInputs: fail };
  const frames: FrameAnalyzer = { available: false, analyze: fail };
  return { id: "gateway", isDevelopment: false, interview, frames, transcriber: null, runner };
}

export function createProviders(cfg: AppConfig): Providers {
  if (!cfg.AI_GATEWAY_API_KEY) {
    return unavailable("provider_unavailable", "AI_GATEWAY_API_KEY mancante: Falcon usa sempre Vercel AI Gateway. Esegui 'falcon init' o imposta la variabile d'ambiente.");
  }
  if (!cfg.EXTERNAL_PROCESSING_APPROVED) {
    return unavailable(
      "provider_not_approved",
      "Elaborazione esterna non approvata: imposta EXTERNAL_PROCESSING_APPROVED=true solo dopo aver verificato Vercel AI Gateway e i modelli scelti.",
    );
  }
  const llm = new LlmClient({
    baseUrl: cfg.AI_GATEWAY_BASE_URL,
    apiKey: cfg.AI_GATEWAY_API_KEY,
    model: cfg.AI_MODEL,
    transcriptionModel: cfg.AI_TRANSCRIPTION_MODEL,
  });
  return {
    id: "gateway",
    isDevelopment: false,
    interview: new LlmInterviewModel(llm),
    frames: new LlmFrameAnalyzer(llm),
    transcriber: cfg.AI_TRANSCRIPTION_MODEL ? new LlmTranscriber(llm) : null,
    runner: new LlmSkillRunner(llm),
  };
}

export type { Providers } from "./ports";
