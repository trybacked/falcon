import { postMessage } from "@/modules/falcon/interview";
import { getSkill } from "@/modules/anchor/service";
import { getSession } from "@/modules/sessions/service";
import { AppError } from "@/shared/errors";
import { CancelledError } from "./errors";
import type { Workspace } from "./runtime";
import { renderContent } from "./view";

export interface ConversationResult {
  sessionId: string;
  skillId: string;
  /** Replies produced during this call, in order. */
  replies: string[];
}

const END_COMMANDS = new Set(["/fine", "/done", "/quit", "/exit"]);
const DRAFT_COMMANDS = new Set(["/bozza", "/draft"]);

async function lastMessage(ws: Workspace, sessionId: string) {
  const { messages, skill } = await getSession(ws.ctx, ws.principal, sessionId);
  return { last: messages.at(-1), skillId: skill.id };
}

function say(ws: Workspace, reply: string) {
  ws.out.line();
  ws.out.line(`${ws.out.style.bold("Falcon")}: ${reply}`);
}

async function showDraft(ws: Workspace, skillId: string) {
  const skill = await getSkill(ws.ctx, ws.principal, skillId);
  ws.out.line();
  renderContent(ws, skill.draft);
  ws.out.line();
}

/**
 * The interview loop. One message with `message`, an interactive dialogue on a TTY, otherwise just
 * the pending question. A trailing user message with no reply (interrupted run) is answered first.
 */
export async function converse(ws: Workspace, sessionId: string, message?: string): Promise<ConversationResult> {
  const replies: string[] = [];
  const { last, skillId } = await lastMessage(ws, sessionId);
  const turn = async (content?: string) => {
    const result = await postMessage(ws.ctx, ws.principal, sessionId, { content });
    replies.push(result.assistantMessage.content);
    say(ws, result.assistantMessage.content);
    if (result.newConflicts) ws.out.warn(ws.t("chat.newConflicts", { n: result.newConflicts }));
  };

  if (message) {
    await turn(message);
    return { sessionId, skillId, replies };
  }
  if (last?.role === "user") await turn();
  else if (last?.role === "assistant") say(ws, last.content);
  if (!ws.prompt.interactive) return { sessionId, skillId, replies };

  ws.out.note(ws.out.style.dim(ws.t("chat.hint")));
  for (;;) {
    let input: string;
    try {
      input = await ws.prompt.ask(ws.out.style.cyan(`${ws.t("chat.you")} ›`));
    } catch (error) {
      if (error instanceof CancelledError) break;
      throw error;
    }
    if (!input) continue;
    const command = input.toLowerCase();
    if (END_COMMANDS.has(command)) break;
    if (DRAFT_COMMANDS.has(command)) {
      await showDraft(ws, skillId);
      continue;
    }
    try {
      await turn(input);
    } catch (error) {
      // The message is stored: a provider outage must not lose what the user said.
      if (!(error instanceof AppError)) throw error;
      ws.out.fail(error.message);
      ws.out.note(ws.t("chat.saved"));
      break;
    }
  }
  return { sessionId, skillId, replies };
}
