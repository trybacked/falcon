import type { Command } from "commander";
import { converse } from "../chat";
import { requireGateway } from "../gateway";
import type { Host } from "../host";
import { readText } from "../input";
import { resumeJobs } from "../ingest";
import { latestSession, resolveSession } from "../resolve";
import type { Workspace } from "../runtime";

export interface ResumeInput {
  session?: string;
  message?: string;
}

/** Continues a session: finishes interrupted processing, answers an unanswered message, then talks. */
export async function resumeSession(ws: Workspace, input: ResumeInput): Promise<void> {
  requireGateway(ws);
  const session = input.session ? await resolveSession(ws, input.session) : await latestSession(ws);
  const outcomes = await resumeJobs(ws, session.id);
  const message = input.message ? await readText(ws, { text: input.message, prompt: ws.t("chat.you") }) : undefined;
  const conversation = await converse(ws, session.id, message);
  ws.out.result(
    { ...conversation, jobs: outcomes.map((o) => ({ type: o.job.type, status: o.status, ...(o.error ? { error: o.error } : {}) })) },
    () => ws.out.note(ws.t("teach.next", { session: session.id, skill: session.skillId })),
  );
}

export function registerResume(program: Command, host: Host) {
  program
    .command("resume [session]")
    .description(host.t("cmd.resume"))
    .option("-m, --message <text>", host.t("opt.message"))
    .action(host.workspace<[string | undefined], { message?: string }>((ws, [session], options) => resumeSession(ws, { session, message: options.message })));
}
