import type { Command } from "commander";
import { startTeaching } from "@/modules/falcon/interview";
import { AppError } from "@/shared/errors";
import { converse } from "../chat";
import { requireGateway } from "../gateway";
import type { Host } from "../host";
import { readText } from "../input";
import { resolveSkill } from "../resolve";
import type { Workspace } from "../runtime";

export interface TeachInput {
  goal?: string;
  file?: string;
  mode: "show" | "explain";
  skill?: string;
}

export async function teachSkill(ws: Workspace, input: TeachInput): Promise<void> {
  const { out, t } = ws;
  requireGateway(ws);
  const goal = await readText(ws, { text: input.goal, file: input.file, prompt: t("teach.askGoal") });
  const skillId = input.skill ? (await resolveSkill(ws, input.skill)).id : undefined;
  const started = await startTeaching(ws.ctx, ws.principal, { goal, mode: input.mode, skillId }, ws.locale);
  if (started.error) {
    out.note(t("chat.saved"));
    throw new AppError(started.error.code, started.error.message);
  }
  const conversation = await converse(ws, started.sessionId);
  const replies = [started.reply!.content, ...conversation.replies];
  out.result({ sessionId: started.sessionId, skillId: started.skillId, replies }, () => {
    out.note(t("teach.next", { session: started.sessionId, skill: started.skillId }));
  });
}

export function registerTeach(program: Command, host: Host) {
  program
    .command("teach [goal]")
    .description(host.t("cmd.teach"))
    .option("--show", host.t("opt.show"))
    .option("-f, --file <path>", host.t("opt.goalFile"))
    .option("-s, --skill <id>", host.t("opt.skillToExtend"))
    .action(
      host.workspace<[string | undefined], { show?: boolean; file?: string; skill?: string }>((ws, [goal], options) =>
        teachSkill(ws, { goal, file: options.file, skill: options.skill, mode: options.show ? "show" : "explain" }),
      ),
    );
}
