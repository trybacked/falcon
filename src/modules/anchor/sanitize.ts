import type { SkillContent } from "./schema";

/** Drops empty list items so draft PATCH/schema validation succeeds while the UI still allows in-progress rows. */
export function sanitizeSkillContentForSave(content: SkillContent): SkillContent {
  return {
    ...content,
    inputs: content.inputs.filter((input) => input.name.trim()),
    steps: content.steps.filter((step) => step.instruction.trim()),
    rules: content.rules.filter((rule) => rule.condition.trim() && rule.decision.trim()),
    exceptions: content.exceptions.filter((item) => item.text.trim()),
    humanOnlySteps: content.humanOnlySteps.filter((item) => item.text.trim()),
  };
}