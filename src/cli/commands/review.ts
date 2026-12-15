import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { getSkillDetail } from "@/modules/anchor/detail";
import { skillContent } from "@/modules/anchor/schema";
import { resolveConflict, updateDraft } from "@/modules/anchor/service";
import { UsageError } from "../errors";
import type { Host } from "../host";
import { pickSkill } from "../resolve";
import type { Workspace } from "../runtime";
import { claimText, renderSkill, shortId } from "../view";

export type ReviewFormat = "readable" | "markdown" | "json";

export interface ReviewInput {
  skill?: string;
  format: ReviewFormat;
  edit?: boolean;
}

const FORMATS: readonly ReviewFormat[] = ["readable", "markdown", "json"];

function openEditor(ws: Workspace, file: string): Promise<void> {
  const { env } = ws.environment;
  const editor = env.VISUAL || env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
  return new Promise((resolve, reject) => {
    const child = spawn(`${editor} "${file}"`, { shell: true, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new UsageError(ws.t("review.editorFailed", { editor, code: String(code) })))));
  });
}

/** Opens the draft as JSON in the user's editor and saves it back (optimistic on the draft revision). */
async function editDraft(ws: Workspace, skillId: string) {
  const detail = await getSkillDetail(ws.ctx, ws.principal, skillId);
  const file = join(tmpdir(), `falcon-${shortId(skillId)}-${Date.now()}.json`);
  await writeFile(file, `${JSON.stringify(detail.draft, null, 2)}\n`);
  try {
    await openEditor(ws, file);
    const content = skillContent.parse(JSON.parse(await readFile(file, "utf8")));
    await updateDraft(ws.ctx, ws.principal, skillId, { content, baseRevision: detail.draftRevision });
    ws.out.success(ws.t("review.saved"));
  } finally {
    await rm(file, { force: true });
  }
}

async function resolveConflicts(ws: Workspace, skillId: string) {
  const { conflicts } = await getSkillDetail(ws.ctx, ws.principal, skillId);
  for (const conflict of conflicts) {
    ws.out.line();
    ws.out.heading(`${conflict.section} · ${shortId(conflict.id)}`);
    ws.out.fields([
      [ws.t("review.current"), claimText(conflict.section, conflict.existing as Record<string, unknown>)],
      [ws.t("review.proposed"), claimText(conflict.section, conflict.proposed as Record<string, unknown>)],
    ]);
    const resolution = await ws.prompt.choose(ws.t("review.resolve"), [
      { value: "keep", label: ws.t("review.keep") },
      { value: "replace", label: ws.t("review.replace") },
    ]);
    await resolveConflict(ws.ctx, ws.principal, skillId, conflict.id, { resolution });
  }
}

/** Shows a skill draft (readable, Markdown or JSON); with a TTY also offers to settle open conflicts. */
export async function reviewSkill(ws: Workspace, input: ReviewInput): Promise<void> {
  const picked = await pickSkill(ws, input.skill);
  if (input.edit) await editDraft(ws, picked.id);
  let detail = await getSkillDetail(ws.ctx, ws.principal, picked.id);
  if (detail.conflicts.length && ws.prompt.interactive && !input.edit) {
    renderSkill(ws, detail);
    await resolveConflicts(ws, picked.id);
    detail = await getSkillDetail(ws.ctx, ws.principal, picked.id);
  }
  ws.out.result(detail, (data) => {
    switch (input.format) {
      case "markdown":
        ws.out.raw(`${data.representations.markdown}\n`);
        break;
      case "json":
        ws.out.raw(`${data.representations.json}\n`);
        break;
      case "readable":
        renderSkill(ws, data);
        break;
      default: {
        const unreachable: never = input.format;
        return unreachable;
      }
    }
  });
}

export function registerReview(program: Command, host: Host) {
  program
    .command("review [skill]")
    .description(host.t("cmd.review"))
    .option("--format <format>", host.t("opt.format"), "readable")
    .option("--edit", host.t("opt.edit"))
    .action(
      host.workspace<[string | undefined], { format: string; edit?: boolean }>((ws, [skill], options) => {
        const format = FORMATS.find((f) => f === options.format);
        if (!format) throw new UsageError(`--format: ${FORMATS.join(" | ")}`);
        return reviewSkill(ws, { skill, format, edit: options.edit });
      }),
    );
}
