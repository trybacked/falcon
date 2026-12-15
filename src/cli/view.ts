import type { ClaimStatus, SkillContent } from "@/modules/anchor/schema";
import type { getSkill } from "@/modules/anchor/service";
import type { getSession } from "@/modules/sessions/service";
import type { TestRow } from "@/modules/nous/tests";
import type { RunResult } from "@/modules/nous/runner";
import type { Shell } from "./runtime";

type SkillView = Awaited<ReturnType<typeof getSkill>>;
type SessionView = Awaited<ReturnType<typeof getSession>>;

const dateOf = (shell: Shell, value: Date | string) =>
  new Intl.DateTimeFormat(shell.locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));

export const shortId = (id: string) => id.slice(0, 8);

export function formatTimestamp(ms: number): string {
  const total = Math.floor(ms / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function claimMark(shell: Shell, status: ClaimStatus): string {
  const { style } = shell.out;
  switch (status) {
    case "confirmed":
      return style.green("✓");
    case "inferred":
      return style.yellow("~");
    case "unknown":
      return style.red("?");
    default: {
      const unreachable: never = status;
      return unreachable;
    }
  }
}

function section(shell: Shell, title: string, lines: string[]) {
  if (!lines.length) return;
  shell.out.line();
  shell.out.heading(title);
  for (const line of lines) shell.out.line(`  ${line}`);
}

/** Readable form of a skill content (draft or published version). */
export function renderContent(shell: Shell, content: SkillContent) {
  const { t, out } = shell;
  const mark = (status: ClaimStatus) => claimMark(shell, status);
  if (content.purpose) out.fields([[t("view.purpose"), content.purpose]]);
  if (content.trigger) out.fields([[t("view.trigger"), content.trigger]]);
  if (content.expectedOutput) out.fields([[t("view.expectedOutput"), content.expectedOutput]]);
  section(
    shell,
    t("view.inputs"),
    content.inputs.map((i) => `- ${i.name}${i.required ? ` (${t("view.required")})` : ""}${i.description ? `: ${i.description}` : ""}`),
  );
  section(shell, t("view.steps"), content.steps.map((s, i) => `${i + 1}. ${mark(s.status)} ${s.instruction}${s.requiresTool ? ` [${s.requiresTool}]` : ""}`));
  section(shell, t("view.rules"), content.rules.map((r) => `${mark(r.status)} ${t("view.if")} ${r.condition} → ${r.decision}`));
  section(shell, t("view.exceptions"), content.exceptions.map((e) => `${mark(e.status)} ${e.text}`));
  section(shell, t("view.humanOnly"), content.humanOnlySteps.map((h) => `${mark(h.status)} ${h.text}`));
  section(shell, t("view.tools"), content.tools.map((x) => `- ${x.name}${x.available ? "" : ` (${t("view.unavailable")})`}${x.description ? `: ${x.description}` : ""}`));
  section(
    shell,
    t("view.openQuestions"),
    content.openQuestions.filter((q) => q.status === "open").map((q) => `- ${q.question}`),
  );
}

export function renderSkill(shell: Shell, skill: SkillView) {
  const { t, out } = shell;
  const { style } = out;
  out.line(`${style.bold(skill.draft.name || skill.name)}  ${style.dim(`${skill.id}`)}`);
  out.line(
    style.dim(
      `${t(`status.${skill.status}`)} · ${skill.latestVersion ? `v${skill.latestVersion}` : t("view.noVersion")} · ${t("view.draftRevision", { n: skill.draftRevision })} · ${dateOf(shell, skill.updatedAt)}`,
    ),
  );
  out.line();
  renderContent(shell, skill.draft);
  const { confirmed, inferred, unknown } = skill.counts;
  out.line();
  out.line(style.dim(`${t("view.claims")}: ${confirmed} ${t("claim.confirmed")} · ${inferred} ${t("claim.inferred")} · ${unknown} ${t("claim.unknown")}`));
  if (skill.conflicts.length) {
    section(
      shell,
      t("view.conflicts", { n: skill.conflicts.length }),
      skill.conflicts.map((c) => `${shortId(c.id)}  ${c.section}`),
    );
  }
}

export function renderSession(shell: Shell, view: SessionView) {
  const { t, out } = shell;
  out.line(`${out.style.bold(view.session.title)}  ${out.style.dim(view.session.id)}`);
  out.line(out.style.dim(`${t(`mode.${view.session.mode}`)} · ${t("view.skill")}: ${view.skill.name} (${shortId(view.skill.id)}) · ${t(`status.${view.skill.status}`)}`));
  if (view.assets.length) {
    section(
      shell,
      t("view.files"),
      view.assets.map((a) => `${shortId(a.id)}  ${a.kind}  ${a.name}  ${a.status}`),
    );
  }
  if (view.jobs.length) {
    section(
      shell,
      t("view.jobs"),
      view.jobs.map((j) => `${shortId(j.id)}  ${j.type}  ${j.status}${j.stage ? ` (${j.stage})` : ""}${j.lastError ? ` — ${j.lastError}` : ""}`),
    );
  }
  section(
    shell,
    t("view.conversation"),
    view.messages.map((m) => `${m.role === "user" ? out.style.cyan(t("chat.you")) : out.style.bold("Falcon")}: ${m.content}`),
  );
}

/** The outcome of running a skill on a case. */
export function renderRunResult(shell: Shell, result: RunResult) {
  const { t, out } = shell;
  out.fields([
    [t("test.decision"), result.decision],
    [t("test.status"), result.status],
  ]);
  if (result.summary) out.line(`\n${result.summary}`);
  if (result.output) out.line(`\n${result.output}`);
  section(shell, t("test.missingInputs"), result.missingInputs.map((n) => `- ${n}`));
  section(shell, t("test.humanActions"), result.humanActions.map((n) => `- ${n}`));
}

export function renderTest(shell: Shell, test: TestRow) {
  const { t, out } = shell;
  out.line(`${out.style.bold(test.outcome.toUpperCase())}  ${out.style.dim(`${test.id} · v${test.version} · ${test.environment}`)}`);
  if (test.expectedDecision) out.fields([[t("test.expected"), test.expectedDecision]]);
  renderRunResult(shell, test.result as unknown as RunResult);
  if (test.correction) out.line(`\n${t("test.correction")}: ${test.correction}`);
}

/** One-line text of a conflicting claim, as stored in the conflict record. */
export function claimText(section: string, claim: Record<string, unknown>): string {
  const text = (key: string) => String(claim[key] ?? "");
  return section === "steps" ? text("instruction") : section === "rules" ? `${text("condition")} → ${text("decision")}` : text("text");
}
