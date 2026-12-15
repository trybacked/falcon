import { createHash } from "node:crypto";
import { parseSkillContent, type OpenQuestion, type SkillContent } from "@/modules/anchor/schema";
import type { EvidenceView, InterviewModel, InterviewTurnInput, InterviewTurnOutput, Locale } from "../ports";

/**
 * DEVELOPMENT PROVIDER. Not a language model: it parses a small, documented line grammar
 * (see README "Development provider") and asks the next unanswered question from a fixed list.
 * It exists so the full product loop is testable offline and deterministically.
 */

type Gap = "trigger" | "inputs" | "steps" | "rules" | "exceptions" | "output" | "human";
const GAPS: Gap[] = ["trigger", "inputs", "steps", "rules", "exceptions", "output", "human"];

const QUESTIONS: Record<Locale, Record<Gap, string>> = {
  it: {
    trigger: "Quando inizia questa attività? Cosa la fa partire?",
    inputs: "Quali informazioni ti servono prima di cominciare? (elenca i dati necessari)",
    steps: "Quali sono i passi che segui, in ordine?",
    rules: "Come decidi cosa fare? Indica i criteri nella forma «Se … allora …».",
    exceptions: "Ci sono eccezioni o casi particolari in cui il procedimento cambia?",
    output: "Qual è il risultato atteso alla fine?",
    human: "Quali parti devono restare a una persona (telefonate, approvazioni, incontri)?",
  },
  en: {
    trigger: "When does this activity start? What triggers it?",
    inputs: "What information do you need before starting? (list the required data)",
    steps: "What steps do you follow, in order?",
    rules: "How do you decide what to do? State the criteria as “If … then …”.",
    exceptions: "Are there exceptions or special cases where the procedure changes?",
    output: "What is the expected result at the end?",
    human: "Which parts must stay with a person (calls, approvals, meetings)?",
  },
};

const TEXT = {
  it: {
    vague: (c: string) => `Hai detto «${c}»: è una regola un po' vaga. Puoi indicare un criterio preciso (soglia, data o condizione verificabile)?`,
    evidence: (n: number) =>
      `Ho ricevuto ${n} nuove evidenze. Il provider di sviluppo non interpreta schermate né audio, quindi non ho dedotto passi dalle immagini. `,
    done: (s: number, r: number, open: number) =>
      `Ecco la competenza proposta: ${s} passi, ${r} regole, ${open} domande aperte. Rivedi, correggi e approva la bozza: non ho certezza di aver capito tutto.`,
  },
  en: {
    vague: (c: string) => `You said “${c}”: that rule is somewhat vague. Can you give a precise criterion (threshold, date or checkable condition)?`,
    evidence: (n: number) =>
      `I received ${n} new evidence items. The development provider does not interpret screens or audio, so I inferred no steps from images. `,
    done: (s: number, r: number, open: number) =>
      `Here is the proposed skill: ${s} steps, ${r} rules, ${open} open questions. Please review, correct and approve the draft: I cannot be sure I understood everything.`,
  },
};

const VAGUE = /\b(di solito|spesso|a volte|circa|più o meno|dipende|usually|often|sometimes|roughly|around|depends)\b/i;
const UNKNOWN = /^(non so|non lo so|boh|i don'?t know|dunno|idk|not sure)\b/i;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const hashId = (prefix: string, text: string) => `${prefix}${createHash("sha1").update(norm(text)).digest("hex").slice(0, 6)}`;
const list = (s: string) => s.split(/[,;]/).map((x) => x.trim()).filter(Boolean);

interface Parsed {
  purpose?: string;
  trigger?: string;
  inputs: { name: string; required: boolean }[];
  steps: string[];
  rules: { condition: string; decision: string }[];
  exceptions: string[];
  tools: string[];
  human: string[];
  output?: string;
}

const RE = {
  purpose: /^(?:obiettivo|scopo|purpose|goal)\s*:\s*(.+)$/i,
  trigger: /^(?:trigger|avvio|quando inizia|when)\s*:\s*(.+)$/i,
  inputs: /^(?:input|inputs|dati necessari|servono|serve|required)\s*:\s*(.+)$/i,
  step: /^(?:\d+\s*[.)]|passo\s*\d*\s*:|step\s*\d*\s*:)\s*(.+)$/i,
  rule: /^(?:regola\s*:|rule\s*:)?\s*(?:se|if)\s+(.+?),?\s+(?:allora|then)\s+(.+)$/i,
  exception: /^(?:eccezione|exception)\s*:\s*(.+)$/i,
  tools: /^(?:strumento|strumenti|tool|tools)\s*:\s*(.+)$/i,
  human: /^(?:umano|solo umano|human|human only|human-only)\s*:\s*(.+)$/i,
  output: /^(?:risultato|output|esito|result|expected output)\s*:\s*(.+)$/i,
};

function parseText(text: string): Parsed {
  const out: Parsed = { inputs: [], steps: [], rules: [], exceptions: [], tools: [], human: [] };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let m: RegExpMatchArray | null;
    if ((m = line.match(RE.purpose))) out.purpose = m[1]!.trim();
    else if ((m = line.match(RE.trigger))) out.trigger = m[1]!.trim();
    else if ((m = line.match(RE.inputs))) {
      for (const item of list(m[1]!)) {
        const optional = /\((facoltativ[oa]|optional)\)/i.test(item);
        out.inputs.push({ name: item.replace(/\((facoltativ[oa]|optional)\)/i, "").trim(), required: !optional });
      }
    } else if ((m = line.match(RE.exception))) out.exceptions.push(m[1]!.trim());
    else if ((m = line.match(RE.tools))) out.tools.push(...list(m[1]!));
    else if ((m = line.match(RE.human))) out.human.push(m[1]!.trim());
    else if ((m = line.match(RE.output))) out.output = m[1]!.trim();
    else if ((m = line.match(RE.rule))) out.rules.push({ condition: m[1]!.trim(), decision: m[2]!.trim() });
    else if ((m = line.match(RE.step))) out.steps.push(m[1]!.trim());
  }
  return out;
}

interface State {
  content: SkillContent;
  skipped: Set<string>;
  questions: OpenQuestion[];
  pending?: { key: string; questionId: string };
}

function ensureQuestion(state: State, id: string, question: string) {
  if (!state.questions.some((q) => q.id === id)) state.questions.push({ id, question, status: "open" });
}

function settleQuestion(state: State, status: "answered" | "unknown", answer?: string) {
  const q = state.questions.find((x) => x.id === state.pending?.questionId);
  if (q) {
    q.status = status;
    q.answer = answer;
  }
}

function applyParsed(state: State, parsed: Parsed, status: "confirmed" | "inferred", refs: string[]) {
  const c = state.content;
  if (parsed.purpose && !c.purpose) c.purpose = parsed.purpose;
  if (parsed.trigger && !c.trigger) c.trigger = parsed.trigger;
  if (parsed.output && !c.expectedOutput) c.expectedOutput = parsed.output;
  for (const i of parsed.inputs) {
    if (!c.inputs.some((x) => norm(x.name) === norm(i.name))) c.inputs.push({ name: i.name, description: "", required: i.required });
  }
  for (const text of parsed.steps) {
    const id = hashId("s", text);
    if (!c.steps.some((s) => s.id === id)) c.steps.push({ id, instruction: text, status, evidenceIds: refs });
  }
  for (const r of parsed.rules) {
    const id = hashId("r", r.condition);
    const vague = VAGUE.test(r.condition) || VAGUE.test(r.decision);
    const existing = c.rules.find((x) => x.id === id);
    if (existing && refs.length > 0 && refs.every((ref) => existing.evidenceIds.includes(ref))) continue; // already applied
    const rule = { id, condition: r.condition, decision: r.decision, status: vague ? ("inferred" as const) : status, evidenceIds: refs };
    if (existing) Object.assign(existing, rule);
    else c.rules.push(rule);
  }
  for (const text of parsed.exceptions) {
    const id = hashId("x", text);
    if (!c.exceptions.some((e) => e.id === id)) c.exceptions.push({ id, text, status, evidenceIds: refs });
  }
  for (const name of parsed.tools) {
    if (!c.tools.some((t) => norm(t.name) === norm(name))) c.tools.push({ name, description: "", available: false });
  }
  for (const text of parsed.human) {
    const id = hashId("h", text);
    if (!c.humanOnlySteps.some((h) => h.id === id)) c.humanOnlySteps.push({ id, text, status, evidenceIds: refs });
  }
}

function filled(c: SkillContent, gap: Gap): boolean {
  switch (gap) {
    case "trigger": return !!c.trigger;
    case "inputs": return c.inputs.length > 0;
    case "steps": return c.steps.length > 0;
    case "rules": return c.rules.length > 0;
    case "exceptions": return c.exceptions.length > 0;
    case "output": return !!c.expectedOutput;
    case "human": return c.humanOnlySteps.length > 0;
    default: { const never: never = gap; return never; }
  }
}

function nextQuestion(state: State, locale: Locale): { key: string; questionId: string; text: string } | null {
  const vague = state.content.rules.find(
    (r) => r.status === "inferred" && VAGUE.test(r.condition + " " + r.decision) && !state.skipped.has(`vague:${r.id}`),
  );
  if (vague) return { key: `vague:${vague.id}`, questionId: `q-vague-${vague.id}`, text: TEXT[locale].vague(vague.condition) };
  for (const gap of GAPS) {
    if (!filled(state.content, gap) && !state.skipped.has(gap)) return { key: gap, questionId: `q-${gap}`, text: QUESTIONS[locale][gap] };
  }
  return null;
}

function skippedFrom(questions: OpenQuestion[]): Set<string> {
  const keys = new Set<string>();
  for (const q of questions) {
    if (q.status === "open") continue;
    keys.add(q.id.startsWith("q-vague-") ? "vague:" + q.id.slice("q-vague-".length) : q.id.slice(2));
  }
  return keys;
}

function evidenceLines(evidence: EvidenceView[]): { parsed: Parsed; refs: string[] } {
  const merged: Parsed = { inputs: [], steps: [], rules: [], exceptions: [], tools: [], human: [] };
  const refs: string[] = [];
  for (const ev of evidence) {
    if (ev.kind === "observation") continue;
    const p = parseText(ev.excerpt);
    const found = p.steps.length + p.rules.length + p.exceptions.length + p.human.length + p.inputs.length;
    if (!found) continue;
    refs.push(ev.ref);
    merged.inputs.push(...p.inputs);
    merged.steps.push(...p.steps);
    merged.rules.push(...p.rules);
    merged.exceptions.push(...p.exceptions);
    merged.human.push(...p.human);
  }
  return { parsed: merged, refs };
}

export class DevInterviewModel implements InterviewModel {
  async turn(input: InterviewTurnInput): Promise<InterviewTurnOutput> {
    const { locale } = input;
    const content = parseSkillContent(structuredClone(input.draft));
    const questions = content.openQuestions.map((q) => ({ ...q }));
    const state: State = { content, skipped: skippedFrom(questions), questions };

    // Evidence-derived content (documents / transcripts) is only ever "inferred".
    const fromEvidence = evidenceLines(input.evidence);
    applyParsed(state, fromEvidence.parsed, "inferred", fromEvidence.refs);

    const pendingQuestion = [...questions].reverse().find((q) => q.status === "open");
    if (pendingQuestion) {
      const key = pendingQuestion.id.startsWith("q-vague-") ? "vague:" + pendingQuestion.id.slice("q-vague-".length) : pendingQuestion.id.slice(2);
      state.pending = { key, questionId: pendingQuestion.id };
    }
    // The model is stateless: only the newest user message is interpreted, on top of the stored draft.
    const userMessages = input.history.filter((m) => m.role === "user");
    const message = input.trigger === "message" ? userMessages.at(-1) : undefined;
    if (message && state.pending && UNKNOWN.test(message.content.trim())) {
      settleQuestion(state, "unknown");
      state.skipped.add(state.pending.key);
      const rule = content.rules.find((r) => `vague:${r.id}` === state.pending!.key);
      if (rule) rule.status = "unknown";
    } else if (message) {
      applyParsed(state, parseText(message.content), "confirmed", message.evidenceRef ? [message.evidenceRef] : []);
      if (userMessages.length === 1 && !content.purpose) content.purpose = message.content.split(/\r?\n/)[0]!.trim().slice(0, 300);
      if (state.pending) {
        settleQuestion(state, "answered", message.content.slice(0, 200));
        state.skipped.add(state.pending.key);
      }
    }

    // Questions are only created once asked; compute the question to ask now.
    const question = nextQuestion(state, locale);
    if (question) ensureQuestion(state, question.questionId, question.text);
    content.openQuestions = state.questions;

    const prefix = input.trigger === "analysis" ? TEXT[locale].evidence(input.evidence.length) : "";
    const reply = question
      ? prefix + question.text
      : prefix + TEXT[locale].done(content.steps.length, content.rules.length, content.openQuestions.filter((q) => q.status !== "answered").length);
    return { proposal: content, reply };
  }
}
