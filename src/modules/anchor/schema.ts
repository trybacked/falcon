import { z } from "zod";

/** Claim reliability: stated by the user (confirmed), deduced (inferred) or explicitly not known. */
export const claimStatus = z.enum(["confirmed", "inferred", "unknown"]);
export type ClaimStatus = z.infer<typeof claimStatus>;

const claimBase = {
  id: z.string().min(1).max(40),
  status: claimStatus.default("inferred"),
  evidenceIds: z.array(z.string()).default([]),
  editedBy: z.object({ userId: z.string(), at: z.string() }).optional(),
};

export const ruleCheck = z.object({
  input: z.string().min(1),
  operator: z.enum(["present", "absent", "future_date", "past_date", "today_date", "equals", "not_equals"]),
  value: z.string().optional(),
});
export type RuleCheck = z.infer<typeof ruleCheck>;

export const skillInput = z.object({
  name: z.string().min(1).max(80),
  description: z.string().default(""),
  required: z.boolean().default(false),
});

export const skillStep = z.object({
  ...claimBase,
  instruction: z.string().min(1),
  /** Name of a tool this step needs. Steps needing an unavailable tool are reported as blocked. */
  requiresTool: z.string().optional(),
});

export const skillRule = z.object({
  ...claimBase,
  condition: z.string().min(1),
  decision: z.string().min(1),
  /** Optional machine-checkable form of the condition, enforced deterministically by the runner. */
  check: ruleCheck.optional(),
  /** Short decision code (e.g. WAIT, SEND) returned when `check` matches. */
  outcomeCode: z.string().max(40).optional(),
});

export const textItem = z.object({ ...claimBase, text: z.string().min(1) });

export const skillTool = z.object({
  name: z.string().min(1),
  description: z.string().default(""),
  available: z.boolean().default(false),
});

export const openQuestion = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  status: z.enum(["open", "answered", "unknown"]).default("open"),
  answer: z.string().optional(),
});

export const skillContent = z.object({
  name: z.string().default(""),
  purpose: z.string().default(""),
  trigger: z.string().default(""),
  inputs: z.array(skillInput).default([]),
  steps: z.array(skillStep).default([]),
  rules: z.array(skillRule).default([]),
  exceptions: z.array(textItem).default([]),
  tools: z.array(skillTool).default([]),
  humanOnlySteps: z.array(textItem).default([]),
  expectedOutput: z.string().default(""),
  openQuestions: z.array(openQuestion).default([]),
});

export type SkillContent = z.output<typeof skillContent>;
export type SkillStep = z.output<typeof skillStep>;
export type SkillRule = z.output<typeof skillRule>;
export type TextItem = z.output<typeof textItem>;
export type OpenQuestion = z.output<typeof openQuestion>;
export type SkillInput = z.output<typeof skillInput>;

export function emptySkillContent(name = ""): SkillContent {
  return skillContent.parse({ name });
}

export function parseSkillContent(value: unknown): SkillContent {
  return skillContent.parse(value);
}

/** All claims carrying provenance, with the section they belong to. */
export function listClaims(content: SkillContent) {
  return [
    ...content.steps.map((c) => ({ section: "steps" as const, claim: c })),
    ...content.rules.map((c) => ({ section: "rules" as const, claim: c })),
    ...content.exceptions.map((c) => ({ section: "exceptions" as const, claim: c })),
    ...content.humanOnlySteps.map((c) => ({ section: "humanOnlySteps" as const, claim: c })),
  ];
}

export function collectEvidenceIds(content: SkillContent): string[] {
  return [...new Set(listClaims(content).flatMap(({ claim }) => claim.evidenceIds))];
}

export function countByStatus(content: SkillContent): Record<ClaimStatus, number> {
  const counts: Record<ClaimStatus, number> = { confirmed: 0, inferred: 0, unknown: 0 };
  for (const { claim } of listClaims(content)) counts[claim.status] += 1;
  return counts;
}
