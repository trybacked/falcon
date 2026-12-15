import type { SkillContent } from "@/modules/anchor/schema";
import type { FrameAnalyzer, SkillRunInput, SkillRunOutput, SkillRunnerModel } from "../ports";

/**
 * DEVELOPMENT PROVIDER runner. It matches rule conditions to the case text by keyword overlap and
 * produces a templated artifact. It is not a model and says so in every output.
 */

const STOP = new Set(["della", "delle", "dello", "degli", "alla", "nella", "sono", "essere", "quando", "that", "this", "with", "from", "have", "when", "then", "allora"]);

const tokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .split(/[^a-z0-9_]+/)
      .filter((w) => w.length >= 4 && !STOP.has(w))
      .map((w) => w.slice(0, 5)),
  );

function overlap(condition: string, haystack: Set<string>): number {
  const wanted = tokens(condition);
  if (wanted.size === 0) return 0;
  let hit = 0;
  for (const w of wanted) if (haystack.has(w)) hit += 1;
  return hit / wanted.size;
}

const THRESHOLD = 0.6;
const LABEL = "[Provider di sviluppo: corrispondenza per parole chiave, non un modello AI]";

export class DevSkillRunner implements SkillRunnerModel {
  async run(input: SkillRunInput): Promise<SkillRunOutput> {
    const { content, deterministic } = input;
    if (deterministic.decision) {
      const rule = content.rules.find((r) => r.id === deterministic.ruleIds[0]);
      return {
        decision: deterministic.decision,
        summary: rule ? `${rule.condition} → ${rule.decision}` : deterministic.decision,
        output: `${LABEL}\nDecisione: ${deterministic.decision}\n${rule ? `Regola applicata: ${rule.condition} → ${rule.decision}` : ""}`.trim(),
        rulesUsed: deterministic.ruleIds,
        needsInformation: [],
      };
    }
    const haystack = tokens(input.caseText + " " + Object.values(input.inputs).join(" "));
    const exception = content.exceptions
      .map((e) => ({ e, score: overlap(e.text, haystack) }))
      .filter((x) => x.score >= THRESHOLD)
      .sort((a, b) => b.score - a.score)[0];
    if (exception) {
      return {
        decision: "HUMAN_REVIEW",
        summary: exception.e.text,
        output: `${LABEL}\nIl caso corrisponde a un'eccezione: ${exception.e.text}\nServe una decisione umana.`,
        rulesUsed: [],
        needsInformation: [],
      };
    }
    const best = content.rules
      .map((r) => ({ r, score: overlap(r.condition, haystack) }))
      .filter((x) => x.score >= THRESHOLD)
      .sort((a, b) => b.score - a.score)[0];
    if (!best) {
      return {
        decision: "NEEDS_INFORMATION",
        summary: "Nessuna regola approvata è applicabile con le informazioni fornite.",
        output: `${LABEL}\nNessuna regola applicabile: servono più informazioni.`,
        rulesUsed: [],
        needsInformation: ["case_description"],
      };
    }
    return {
      decision: best.r.outcomeCode ?? best.r.decision,
      summary: `${best.r.condition} → ${best.r.decision}`,
      output: `${LABEL}\nRegola applicata: ${best.r.condition} → ${best.r.decision}\nRisultato atteso: ${content.expectedOutput || "non specificato"}`,
      rulesUsed: [best.r.id],
      needsInformation: [],
    };
  }

  async extractInputs({ content, caseText }: { content: SkillContent; caseText: string }): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const input of content.inputs) {
      const escaped = input.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = caseText.match(new RegExp(`^\\s*${escaped}\\s*[:=]\\s*(.+)$`, "im"));
      if (m) out[input.name] = m[1]!.trim();
    }
    return out;
  }
}

/** Frames are kept as evidence, but no visual interpretation is invented. */
export class NoFrameAnalyzer implements FrameAnalyzer {
  readonly available = false;
  async analyze() {
    return [];
  }
}
