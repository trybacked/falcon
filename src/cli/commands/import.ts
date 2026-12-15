import type { Command } from "commander";
import { ExitCode, type ExitCodeValue } from "../errors";
import { requireGateway } from "../gateway";
import type { Host } from "../host";
import { inspectFile } from "../ingest";
import { resolvePath } from "../input";
import type { Workspace } from "../runtime";
import { ingestAndConverse, openSession, type FileSessionResult } from "../sessionFlow";

export interface ImportInput {
  files: string[];
  session?: string;
  goal?: string;
  skill?: string;
}

export const exitCodeOf = (result: FileSessionResult): ExitCodeValue =>
  result.jobs.some((job) => job.status === "failed") ? ExitCode.failure : ExitCode.ok;

/** Imports recordings, documents or voice notes into a session and analyzes them. */
export async function importFiles(ws: Workspace, input: ImportInput): Promise<ExitCodeValue> {
  requireGateway(ws);
  const files = input.files.map((file) => resolvePath(ws, file));
  for (const file of files) await inspectFile(ws, file);
  const sessionId = await openSession(ws, {
    session: input.session,
    goal: input.goal,
    skill: input.skill,
    fallbackGoal: ws.t("import.defaultGoal", { files: input.files.join(", ") }),
  });
  const result = await ingestAndConverse(ws, sessionId, files);
  ws.out.result(result, () => ws.out.note(ws.t("teach.next", { session: sessionId, skill: result.skillId })));
  return exitCodeOf(result);
}

export function registerImport(program: Command, host: Host) {
  program
    .command("import <files...>")
    .description(host.t("cmd.import"))
    .option("--session <id>", host.t("opt.session"))
    .option("-g, --goal <text>", host.t("opt.goal"))
    .option("-s, --skill <id>", host.t("opt.skillToExtend"))
    .action(host.workspace<[string[]], { session?: string; goal?: string; skill?: string }>((ws, [files], options) => importFiles(ws, { files, ...options })));
}
