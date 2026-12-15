import type { Command } from "commander";
import { AppError } from "@/shared/errors";
import { ArchiveLockedError } from "@/infrastructure/lock";
import { describeError, exitCodeFor, ExitCode, type ExitCodeValue } from "./errors";
import type { Translate } from "./i18n";
import { Output } from "./output";
import { createShell, withArchive, withWorkspace, type Archive, type Environment, type GlobalOptions, type Shell, type Workspace } from "./runtime";

/** A handler may return a non-zero exit code to report a partial failure without throwing. */
type Handler<Context, Args extends unknown[], Options> = (context: Context, args: Args, options: Options) => Promise<void | ExitCodeValue>;

/**
 * Adapts command handlers to commander: builds the shell (and opens the archive when the handler
 * needs it), then turns any thrown error into a message and a stable exit code.
 */
export class Host {
  exitCode: ExitCodeValue = ExitCode.ok;

  constructor(
    readonly environment: Environment,
    readonly t: Translate,
  ) {}

  shell<Args extends unknown[], Options>(handler: Handler<Shell, Args, Options>) {
    return this.wrap(handler);
  }

  archive<Args extends unknown[], Options>(handler: Handler<Archive, Args, Options>) {
    return this.wrap((shell: Shell, args: Args, options: Options) => withArchive(shell, (archive) => handler(archive, args, options)));
  }

  workspace<Args extends unknown[], Options>(handler: Handler<Workspace, Args, Options>) {
    return this.wrap((shell: Shell, args: Args, options: Options) => withWorkspace(shell, (workspace) => handler(workspace, args, options)));
  }

  private wrap<Args extends unknown[], Options>(handler: Handler<Shell, Args, Options>) {
    return async (...received: unknown[]): Promise<void> => {
      const command = received.at(-1) as Command;
      const options = received.at(-2) as Options;
      const args = received.slice(0, -2) as Args;
      const globals = command.optsWithGlobals<GlobalOptions>();
      let shell: Shell | undefined;
      try {
        shell = createShell(globals, this.environment);
        this.exitCode = (await handler(shell, args, options)) ?? ExitCode.ok;
      } catch (error) {
        this.report(error, shell, globals);
      } finally {
        shell?.prompt.close();
      }
    };
  }

  private report(error: unknown, shell: Shell | undefined, globals: GlobalOptions) {
    const code = exitCodeFor(error);
    this.exitCode = code;
    if (code === ExitCode.cancelled) return;
    const out =
      shell?.out ??
      new Output({ json: Boolean(globals.json), color: false, stdout: this.environment.stdout, stderr: this.environment.stderr });
    const message =
      error instanceof ArchiveLockedError ? this.t("error.busy", { pid: error.pid }) : describeError(error);
    out.error(error instanceof AppError ? error.code : "error", message, code);
  }
}
