import { strToU8, zipSync } from "fflate";
import type { AppContext } from "@/infrastructure/context";
import type { Principal } from "@/modules/auth/service";
import { evidenceByIds, getVersion } from "./service";
import { collectEvidenceIds, type SkillContent } from "./schema";

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bbk_[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(?:api[_-]?key|secret|token|password|passwd|pwd)\b\s*[:=]\s*["']?[^\s"',;]{6,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((acc, re) => acc.replace(re, "[REDACTED]"), text);
}

function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}

export const slugify = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "skill";

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const yamlString = (s: string) => JSON.stringify(oneLine(s));

const STATUS_LABEL = { confirmed: "confirmed", inferred: "inferred", unknown: "unknown" } as const;

export function renderSkillMarkdown(content: SkillContent, meta: { skillId: string; version: number }): string {
  const lines: string[] = [
    "---",
    `name: ${slugify(content.name)}`,
    `description: ${yamlString(content.purpose || content.name)}`,
    "---",
    "",
    `# ${content.name}`,
    "",
    `> Backed skill \`${meta.skillId}\` v${meta.version}. Taught by a person and approved by a person. A successful test shows reuse on a defined case; it does not certify autonomous execution of the whole process.`,
    "",
    "## Purpose",
    content.purpose || "_Not specified._",
    "",
    "## Trigger",
    content.trigger || "_Not specified._",
    "",
  ];
  if (content.inputs.length) {
    lines.push("## Inputs", ...content.inputs.map((i) => `- \`${i.name}\` (${i.required ? "required" : "optional"})${i.description ? `: ${i.description}` : ""}`), "");
  }
  if (content.steps.length) {
    lines.push(
      "## Procedure",
      ...content.steps.map(
        (s, i) => `${i + 1}. ${s.instruction} _[${STATUS_LABEL[s.status]}]_${s.requiresTool ? ` — requires tool \`${s.requiresTool}\`` : ""}`,
      ),
      "",
    );
  }
  if (content.rules.length) {
    lines.push(
      "## Decision rules",
      ...content.rules.map(
        (r) => `- **If** ${r.condition} **then** ${r.decision}${r.outcomeCode ? ` (\`${r.outcomeCode}\`)` : ""} _[${STATUS_LABEL[r.status]}]_`,
      ),
      "",
      "Rules marked `inferred` were not stated explicitly; rules marked `unknown` must be escalated to a human.",
      "",
    );
  }
  if (content.exceptions.length) {
    lines.push("## Exceptions", ...content.exceptions.map((e) => `- ${e.text} _[${STATUS_LABEL[e.status]}]_`), "");
  }
  if (content.humanOnlySteps.length) {
    lines.push("## Human-only steps (do not perform; hand over to a person)", ...content.humanOnlySteps.map((h) => `- ${h.text}`), "");
  }
  lines.push(
    "## Tools",
    content.tools.length
      ? content.tools.map((t) => `- \`${t.name}\`${t.available ? "" : " (not available: treat dependent steps as blocked or human-only)"}`).join("\n")
      : "- None. Produce text artifacts only; do not send messages, place calls or modify external systems.",
    "",
    "## Expected output",
    content.expectedOutput || "_Not specified._",
    "",
  );
  const open = content.openQuestions.filter((q) => q.status !== "answered");
  if (open.length) {
    lines.push("## Open questions", ...open.map((q) => `- ${q.question}${q.status === "unknown" ? " _(the teacher does not know)_" : ""}`), "");
  }
  lines.push(
    "## When information is missing",
    "If a required input is absent or no rule applies, ask for clarification instead of guessing.",
    "",
  );
  return redactSecrets(lines.join("\n"));
}

/** The two underlying representations of a skill, as shown next to the readable one. */
export function skillRepresentations(content: SkillContent, meta: { skillId: string; version: number }) {
  return {
    markdown: renderSkillMarkdown(content, meta),
    json: JSON.stringify(redactDeep({ schemaVersion: 1, skillId: meta.skillId, content }), null, 2),
  };
}

export interface ExportFile {
  name: string;
  content: string;
}

export interface ExportOptions {
  /** Source excerpts may contain confidential data; excluded unless explicitly requested. */
  includeExcerpts?: boolean;
}

export async function buildExport(ctx: AppContext, principal: Principal, skillId: string, version: number, opts: ExportOptions = {}) {
  const { content, version: row } = await getVersion(ctx, principal, skillId, version);
  const sources = await evidenceByIds(ctx.db, principal.workspaceId, collectEvidenceIds(content));
  const json = redactDeep({
    schemaVersion: 1,
    skillId,
    version: row.version,
    approvedAt: row.approvedAt.toISOString(),
    content,
    sources: sources.map((s) => ({
      id: s.id,
      kind: s.kind,
      label: s.label,
      timestampMs: s.timestampMs,
      available: s.available,
      ...(opts.includeExcerpts && s.available ? { excerpt: s.excerpt } : {}),
    })),
    excludedByDefault: ["raw recordings", "frames", "source excerpts", "credentials"],
  });
  const files: ExportFile[] = [
    { name: "SKILL.md", content: renderSkillMarkdown(content, { skillId, version: row.version }) },
    { name: "skill.json", content: JSON.stringify(json, null, 2) },
  ];
  return { files, filename: `${slugify(content.name)}-v${row.version}` };
}

export function zipFiles(files: ExportFile[]): Uint8Array {
  return zipSync(Object.fromEntries(files.map((f) => [f.name, strToU8(f.content)])));
}
