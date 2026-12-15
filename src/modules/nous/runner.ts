import type { Providers } from "@/infrastructure/providers/ports";
import type { SkillContent } from "@/modules/anchor/schema";
import { evaluateCheck } from "./rules";

export type RunStatus = "completed" | "needs_information" | "blocked" | "human_review";

export interface RunResult {
  status: RunStatus;
  decision: string;
  summary: string;
  /** A generated text artifact. Never evidence that an external action took place. */
  output: string;
  rulesUsed: { id: string; condition: string; decision: string }[];
  humanActions: string[];
  blockedSteps: { id: string; instruction: string; tool: string }[];
  missingInputs: string[];
  /** True when the decision came from deterministic rule checks instead of the model. */
  deterministic: boolean;
  provider: { id: string; development: boolean };
  asOf: string;
  inputs: Record<string, string>;
  /** Always false: the MVP never sends, calls or modifies anything outside Backed. */
  externalActionsPerformed: false;
}

export interface RunRequest {
  inputs: Record<string, string>;
  caseText: string;
  asOf: Date;
  locale: "it" | "en";
}

const clean = (inputs: Record<string, string>) =>
  Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));

/** Bounded skill runner: validates inputs, applies deterministic checks, then drafts a text artifact. */
export async function runSkill(providers: Providers, content: SkillContent, req: RunRequest): Promise<RunResult> {
  let inputs = clean(req.inputs);
  const required = content.inputs.filter((i) => i.required).map((i) => i.name);
  if (req.caseText.trim() && required.some((n) => !inputs[n])) {
    const extracted = clean(await providers.runner.extractInputs({ content, caseText: req.caseText }));
    inputs = { ...extracted, ...inputs };
  }

  const base = {
    inputs,
    asOf: req.asOf.toISOString().slice(0, 10),
    provider: { id: providers.id, development: providers.isDevelopment },
    externalActionsPerformed: false as const,
    humanActions: content.humanOnlySteps.map((h) => h.text),
    blockedSteps: content.steps
      .filter((s) => s.requiresTool && !content.tools.some((t) => t.name === s.requiresTool && t.available))
      .map((s) => ({ id: s.id, instruction: s.instruction, tool: s.requiresTool! })),
  };

  const missingInputs = required.filter((n) => !inputs[n]);
  if (missingInputs.length) {
    return {
      ...base,
      status: "needs_information",
      decision: "NEEDS_INFORMATION",
      summary: "Mancano informazioni obbligatorie: nessuna decisione è stata presa.",
      output: "",
      rulesUsed: [],
      missingInputs,
      deterministic: true,
    };
  }

  let deterministicRule: SkillContent["rules"][number] | undefined;
  for (const rule of content.rules) {
    if (rule.check && evaluateCheck(rule.check, inputs, req.asOf) === "match") {
      deterministicRule = rule;
      break;
    }
  }
  const decisionFixed = deterministicRule ? (deterministicRule.status === "unknown" ? "HUMAN_REVIEW" : deterministicRule.outcomeCode ?? deterministicRule.decision) : undefined;

  const model = await providers.runner.run({
    content,
    inputs,
    caseText: req.caseText,
    deterministic: { decision: decisionFixed, ruleIds: deterministicRule ? [deterministicRule.id] : [] },
    locale: req.locale,
  });

  const ruleById = new Map(content.rules.map((r) => [r.id, r]));
  const rulesUsed = (deterministicRule ? [deterministicRule.id] : model.rulesUsed)
    .map((id) => ruleById.get(id))
    .filter((r): r is NonNullable<typeof r> => !!r)
    .map((r) => ({ id: r.id, condition: r.condition, decision: r.decision }));
  const decision = decisionFixed ?? model.decision;

  let status: RunStatus = "completed";
  if (decision === "NEEDS_INFORMATION") status = "needs_information";
  else if (decision === "HUMAN_REVIEW") status = "human_review";
  else if (base.blockedSteps.length) status = "blocked";

  return {
    ...base,
    status,
    decision,
    summary: model.summary,
    output: model.output,
    rulesUsed,
    missingInputs: status === "needs_information" ? model.needsInformation : [],
    deterministic: !!deterministicRule,
  };
}
