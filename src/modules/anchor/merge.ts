import type { OpenQuestion, SkillContent, SkillRule, SkillStep, TextItem } from "./schema";

export type ClaimSection = "steps" | "rules" | "exceptions" | "humanOnlySteps";
type Claim = SkillStep | SkillRule | TextItem;

export interface ProposedConflict {
  section: ClaimSection;
  itemId: string;
  existing: Claim;
  proposed: Claim;
}

export interface MergeResult {
  content: SkillContent;
  conflicts: ProposedConflict[];
  changed: boolean;
}

const normalize = (value: string | undefined) => (value ?? "").toLowerCase().replace(/\s+/g, " ").trim();

export function claimSignature(section: ClaimSection, claim: Claim): string {
  if (section === "steps") {
    const s = claim as SkillStep;
    return normalize(s.instruction) + "|" + normalize(s.requiresTool);
  }
  if (section === "rules") {
    const r = claim as SkillRule;
    return [normalize(r.condition), normalize(r.decision), JSON.stringify(r.check ?? null), normalize(r.outcomeCode)].join("|");
  }
  return normalize((claim as TextItem).text);
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

function mergeClaims<T extends Claim>(
  section: ClaimSection,
  current: T[],
  proposed: T[],
  allowed: Set<string> | undefined,
  conflicts: ProposedConflict[],
): { items: T[]; changed: boolean } {
  const items = current.map((c) => ({ ...c }));
  let changed = false;
  for (const raw of proposed) {
    const candidate = {
      ...raw,
      evidenceIds: allowed ? raw.evidenceIds.filter((id) => allowed.has(id)) : raw.evidenceIds,
    } as T;
    const index = items.findIndex((c) => c.id === candidate.id);
    if (index === -1) {
      items.push(candidate);
      changed = true;
      continue;
    }
    const existing = items[index] as T;
    if (claimSignature(section, existing) === claimSignature(section, candidate)) {
      const evidenceIds = union(existing.evidenceIds, candidate.evidenceIds);
      const status = existing.status === "confirmed" || candidate.status !== "confirmed" ? existing.status : "confirmed";
      if (evidenceIds.length !== existing.evidenceIds.length || status !== existing.status) {
        items[index] = { ...existing, evidenceIds, status };
        changed = true;
      }
    } else if (existing.status === "confirmed") {
      conflicts.push({ section, itemId: existing.id, existing, proposed: candidate });
    } else {
      items[index] = { ...candidate, evidenceIds: union(existing.evidenceIds, candidate.evidenceIds) };
      changed = true;
    }
  }
  return { items, changed };
}

function mergeQuestions(current: OpenQuestion[], proposed: OpenQuestion[]) {
  const items = current.map((q) => ({ ...q }));
  let changed = false;
  for (const q of proposed) {
    const index = items.findIndex((c) => c.id === q.id);
    if (index === -1) {
      items.push(q);
      changed = true;
    } else if (items[index]!.status === "open" && q.status !== "open") {
      items[index] = { ...items[index]!, status: q.status, answer: q.answer };
      changed = true;
    }
  }
  return { items, changed };
}

/**
 * Applies a model/session proposal to the current draft without ever overwriting a confirmed
 * claim: disagreements with confirmed claims are returned as conflicts for explicit resolution.
 * The proposal never deletes content and never grants tool availability.
 */
export function mergeProposal(current: SkillContent, proposed: SkillContent, allowedEvidenceIds?: Set<string>): MergeResult {
  const conflicts: ProposedConflict[] = [];
  let changed = false;
  const result: SkillContent = { ...current };

  for (const field of ["name", "purpose", "trigger", "expectedOutput"] as const) {
    if (!current[field].trim() && proposed[field].trim()) {
      result[field] = proposed[field];
      changed = true;
    }
  }

  const known = new Set(current.inputs.map((i) => normalize(i.name)));
  const newInputs = proposed.inputs.filter((i) => !known.has(normalize(i.name)));
  if (newInputs.length) {
    result.inputs = [...current.inputs, ...newInputs];
    changed = true;
  }

  const knownTools = new Set(current.tools.map((t) => normalize(t.name)));
  const newTools = proposed.tools.filter((t) => !knownTools.has(normalize(t.name))).map((t) => ({ ...t, available: false }));
  if (newTools.length) {
    result.tools = [...current.tools, ...newTools];
    changed = true;
  }

  for (const section of ["steps", "rules", "exceptions", "humanOnlySteps"] as const) {
    const merged = mergeClaims(
      section,
      current[section] as Claim[],
      proposed[section] as Claim[],
      allowedEvidenceIds,
      conflicts,
    );
    (result[section] as Claim[]) = merged.items;
    changed ||= merged.changed;
  }

  const questions = mergeQuestions(current.openQuestions, proposed.openQuestions);
  result.openQuestions = questions.items;
  changed ||= questions.changed;

  return { content: result, conflicts, changed };
}

export function applyConflictResolution(
  content: SkillContent,
  conflict: { section: ClaimSection; itemId: string; proposed: Claim },
  actor: { userId: string; at: string },
): SkillContent {
  const next: SkillContent = { ...content };
  const list = (content[conflict.section] as Claim[]).map((c) =>
    c.id === conflict.itemId
      ? { ...conflict.proposed, id: c.id, status: "confirmed" as const, editedBy: actor, evidenceIds: union(c.evidenceIds, conflict.proposed.evidenceIds) }
      : c,
  );
  (next[conflict.section] as Claim[]) = list;
  return next;
}
