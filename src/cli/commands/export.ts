import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import type { Command } from "commander";
import { buildExport, zipFiles } from "@/modules/anchor/export";
import { conflict } from "@/shared/errors";
import { loadSkillRow } from "@/modules/anchor/service";
import { UsageError } from "../errors";
import type { Host } from "../host";
import { resolvePath } from "../input";
import { pickSkill } from "../resolve";
import type { Workspace } from "../runtime";

export type ExportFormat = "md" | "json" | "zip";

export interface ExportInput {
  skill?: string;
  version?: number;
  format: ExportFormat;
  /** File or directory; `-` writes to stdout. Defaults: zip → current directory, md/json → stdout. */
  out?: string;
  includeExcerpts?: boolean;
}

const FORMATS: readonly ExportFormat[] = ["md", "json", "zip"];
const STDOUT = "-";

/** A destination is a directory when it exists as one or has no file extension. */
async function isDirectory(path: string) {
  return (await stat(path).then((s) => s.isDirectory(), () => false)) || extname(path) === "";
}

/** Exports an approved version as SKILL.md, skill.json or a ZIP with both. Raw recordings never leave the archive. */
export async function exportSkill(ws: Workspace, input: ExportInput): Promise<void> {
  const picked = await pickSkill(ws, input.skill);
  const row = await loadSkillRow(ws.ctx.db, ws.principal.workspaceId, picked.id);
  const version = input.version ?? row.latestVersion;
  if (version < 1) throw conflict(ws.t("export.notPublished"));
  const { files, filename } = await buildExport(ws.ctx, ws.principal, picked.id, version, { includeExcerpts: input.includeExcerpts });

  const payload: { name: string; data: string | Uint8Array } = (() => {
    switch (input.format) {
      case "md":
        return { name: `${filename}.md`, data: files.find((f) => f.name === "SKILL.md")!.content };
      case "json":
        return { name: `${filename}.json`, data: files.find((f) => f.name === "skill.json")!.content };
      case "zip":
        return { name: `${filename}.zip`, data: zipFiles(files) };
      default: {
        const unreachable: never = input.format;
        return unreachable;
      }
    }
  })();

  const target = input.out ?? (input.format === "zip" ? "." : STDOUT);
  if (target === STDOUT) {
    if (ws.out.json) throw new UsageError(ws.t("export.jsonStdout"));
    ws.out.raw(payload.data);
    return;
  }
  const resolved = resolvePath(ws, target);
  const path = (await isDirectory(resolved)) ? join(resolved, payload.name) : resolved;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, payload.data);
  ws.out.result({ skillId: picked.id, version, format: input.format, path }, () => ws.out.success(ws.t("export.written", { path })));
}

export function registerExport(program: Command, host: Host) {
  program
    .command("export [skill]")
    .description(host.t("cmd.export"))
    .option("--version <n>", host.t("opt.version"), Number)
    .option("--format <format>", host.t("opt.exportFormat"), "zip")
    .option("-o, --out <path>", host.t("opt.out"))
    .option("--include-excerpts", host.t("opt.includeExcerpts"))
    .action(
      host.workspace<[string | undefined], { version?: number; format: string; out?: string; includeExcerpts?: boolean }>((ws, [skill], options) => {
        const format = FORMATS.find((f) => f === options.format);
        if (!format) throw new UsageError(`--format: ${FORMATS.join(" | ")}`);
        return exportSkill(ws, { skill, version: options.version, format, out: options.out, includeExcerpts: options.includeExcerpts });
      }),
    );
}
