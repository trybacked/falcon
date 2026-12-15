import type { Command } from "commander";
import { recordScreen } from "../capture/recorder";
import type { ExitCodeValue } from "../errors";
import { UsageError } from "../errors";
import { requireGateway } from "../gateway";
import type { Host } from "../host";
import type { Workspace } from "../runtime";
import { ingestAndConverse, openSession } from "../sessionFlow";
import { exitCodeOf } from "./import";

export interface RecordInput {
  session?: string;
  goal?: string;
  skill?: string;
  seconds?: number;
  microphone?: string | true;
  yes?: boolean;
}

async function confirmConsent(ws: Workspace, input: RecordInput): Promise<void> {
  const { prompt, out, t } = ws;
  if (input.yes) return;
  if (!prompt.interactive) throw new UsageError(t("record.needsYes"));
  out.note(t("record.consentDetails", { days: ws.config.RECORDING_RETENTION_DAYS }));
  if (!(await prompt.confirm(t("record.consent"), false))) throw new UsageError(t("record.declined"));
}

/** Records the screen (optionally with the microphone), then analyzes it and continues the interview. */
export async function recordSession(ws: Workspace, input: RecordInput): Promise<ExitCodeValue> {
  requireGateway(ws);
  await confirmConsent(ws, input);
  const sessionId = await openSession(ws, { session: input.session, goal: input.goal, skill: input.skill, fallbackGoal: ws.t("record.defaultGoal") });
  const recording = await recordScreen(ws, { seconds: input.seconds, microphone: input.microphone });
  ws.out.success(ws.t("record.saved", { file: recording.file, seconds: recording.durationSec }));
  const result = await ingestAndConverse(ws, sessionId, [recording.file]);
  ws.out.result({ ...result, recording: recording.file }, () => ws.out.note(ws.t("teach.next", { session: sessionId, skill: result.skillId })));
  return exitCodeOf(result);
}

const seconds = (value: string) => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new UsageError(`--duration: ${value}`);
  return parsed;
};

export function registerRecord(program: Command, host: Host) {
  program
    .command("record")
    .description(host.t("cmd.record"))
    .option("--session <id>", host.t("opt.session"))
    .option("-g, --goal <text>", host.t("opt.goal"))
    .option("-s, --skill <id>", host.t("opt.skillToExtend"))
    .option("-d, --duration <seconds>", host.t("opt.duration"), seconds)
    .option("--mic [device]", host.t("opt.mic"))
    .option("-y, --yes", host.t("opt.yesConsent"))
    .action(
      host.workspace<[], { session?: string; goal?: string; skill?: string; duration?: number; mic?: string | true; yes?: boolean }>((ws, _args, options) =>
        recordSession(ws, { session: options.session, goal: options.goal, skill: options.skill, seconds: options.duration, microphone: options.mic, yes: options.yes }),
      ),
    );
}
