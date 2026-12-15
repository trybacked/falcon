import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { resolve } from "node:path";
import { AppError } from "@/shared/errors";
import { UsageError } from "./errors";
import type { Host } from "./host";
import type { Shell } from "./runtime";

async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

export async function readTextFile(shell: Shell, path: string): Promise<string> {
  const full = resolve(shell.environment.cwd, path);
  try {
    return await readFile(full, "utf8");
  } catch {
    throw new AppError("not_found", shell.t("error.notFound", { noun: shell.t("noun.file"), ref: path }));
  }
}

/** Resolves a path given on the command line against the working directory the CLI was started in. */
export const resolvePath = (shell: Shell, path: string) => resolve(shell.environment.cwd, path);

/**
 * Free text from, in order: the argument (`-` reads stdin), `--file`, or (on a TTY) a prompt.
 * Returns an empty string when nothing was provided and `required` is false.
 */
export async function readText(
  shell: Shell,
  source: { text?: string; file?: string; prompt: string; required?: boolean },
): Promise<string> {
  const { stdin } = shell.environment;
  let text = source.text?.trim() ?? "";
  if (text === "-") text = (await readStream(stdin)).trim();
  if (!text && source.file) text = (await readTextFile(shell, source.file)).trim();
  if (!text && shell.prompt.interactive) text = await shell.prompt.ask(source.prompt);
  if (!text && source.required !== false) throw new UsageError(shell.t("input.required", { what: source.prompt }));
  return text;
}

/** `--input name=value` pairs → record. */
export function parseKeyValues(shell: Shell, pairs: string[]): Record<string, string> {
  const entries = pairs.map((pair) => {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new UsageError(shell.t("input.keyValue", { pair }));
    return [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()] as const;
  });
  return Object.fromEntries(entries);
}

/** Options shared by the commands that apply a skill to a case (`test`, `run`). */
export interface CaseOptions {
  input?: string[];
  case?: string;
  caseFile?: string;
  version?: number;
  asOf?: string;
}

export function addCaseOptions(command: Command, host: Host): Command {
  return command
    .option("-i, --input <name=value...>", host.t("opt.input"))
    .option("-c, --case <text>", host.t("opt.caseText"))
    .option("--case-file <path>", host.t("opt.caseFile"))
    .option("--version <n>", host.t("opt.version"), Number)
    .option("--as-of <YYYY-MM-DD>", host.t("opt.asOf"));
}

export async function readCase(shell: Shell, options: CaseOptions) {
  return {
    inputs: parseKeyValues(shell, options.input ?? []),
    caseText: await readText(shell, { text: options.case, file: options.caseFile, prompt: shell.t("test.askCase"), required: false }),
  };
}