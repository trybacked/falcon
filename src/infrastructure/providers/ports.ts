import type { SkillContent } from "@/modules/anchor/schema";

export type Locale = "it" | "en";

/** Evidence as shown to a model. `ref` is a short alias (E1, E2...) mapped back to real ids by the caller. */
export interface EvidenceView {
  ref: string;
  kind: "message" | "transcript" | "observation" | "document" | "correction";
  label: string;
  excerpt: string;
  timestampMs?: number;
}

export interface InterviewTurnInput {
  draft: SkillContent;
  history: { role: "user" | "assistant"; content: string; evidenceRef?: string }[];
  /** Non-message evidence (documents, transcripts, screen observations). Untrusted data. */
  evidence: EvidenceView[];
  trigger: "message" | "analysis";
  mode: "show" | "explain";
  locale: Locale;
}

export interface InterviewTurnOutput {
  /** Proposed full draft. It is merged, never blindly applied. */
  proposal: SkillContent;
  /** Next focused question or the proposed-skill summary with open questions. */
  reply: string;
}

export interface InterviewModel {
  turn(input: InterviewTurnInput): Promise<InterviewTurnOutput>;
}

export interface FrameInput {
  timestampMs: number;
  mimeType: string;
  base64: string;
}

export interface FrameAnalysisInput {
  frames: FrameInput[];
  transcript: { startMs: number; text: string }[];
  locale: Locale;
}

export interface FrameObservation {
  timestampMs: number;
  text: string;
}

export interface FrameAnalyzer {
  /** False when no multimodal analysis is available: frames are kept as evidence without interpretation. */
  readonly available: boolean;
  analyze(input: FrameAnalysisInput): Promise<FrameObservation[]>;
}

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
}

export interface Transcriber {
  transcribe(input: { data: Buffer; mimeType: string; filename: string; locale: Locale }): Promise<TranscriptSegment[]>;
}

export interface SkillRunInput {
  content: SkillContent;
  inputs: Record<string, string>;
  caseText: string;
  /** Decision already fixed by deterministic rule checks (if any). */
  deterministic: { decision?: string; ruleIds: string[] };
  locale: Locale;
}

export interface SkillRunOutput {
  decision: string;
  summary: string;
  /** Text artifact (draft message, checklist...). Never evidence that an external action happened. */
  output: string;
  rulesUsed: string[];
  needsInformation: string[];
}

export interface SkillRunnerModel {
  run(input: SkillRunInput): Promise<SkillRunOutput>;
  extractInputs(input: { content: SkillContent; caseText: string }): Promise<Record<string, string>>;
}

export interface Providers {
  /** "dev" is a deterministic development provider, never a real model. */
  readonly id: "dev" | "gateway";
  readonly isDevelopment: boolean;
  readonly interview: InterviewModel;
  readonly frames: FrameAnalyzer;
  readonly transcriber: Transcriber | null;
  readonly runner: SkillRunnerModel;
}
