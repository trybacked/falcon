import { CancelledError, UsageError } from "./errors";
import type { Shell } from "./runtime";

/** Asks for explicit approval. Non-interactive runs must pass `--yes`; declining ends the command. */
export async function approve(shell: Shell, question: string, yes: boolean | undefined): Promise<void> {
  if (yes) return;
  if (!shell.prompt.interactive) throw new UsageError(shell.t("confirm.needsYes"));
  if (!(await shell.prompt.confirm(question, false))) throw new CancelledError();
}
