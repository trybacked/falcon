import { Command, CommanderError } from "commander";
import { registerCleanup } from "./commands/cleanup";
import { registerDoctor } from "./commands/doctor";
import { registerExport } from "./commands/export";
import { registerImport } from "./commands/import";
import { registerInit } from "./commands/init";
import { registerPublish } from "./commands/publish";
import { registerRecord } from "./commands/record";
import { registerResume } from "./commands/resume";
import { registerReview } from "./commands/review";
import { registerRun } from "./commands/run";
import { registerSessions } from "./commands/sessions";
import { registerSkills } from "./commands/skills";
import { registerTeach } from "./commands/teach";
import { registerJudge, registerTest } from "./commands/test";
import { registerWorkspace } from "./commands/workspace";
import { describeError, ExitCode, exitCodeFor, type ExitCodeValue } from "./errors";
import { guidedFlow } from "./flow";
import { Host } from "./host";
import { createTranslator } from "./i18n";
import { loadShellConfig, processEnvironment, resolveLocale, type Environment, type GlobalOptions } from "./runtime";
import { ProfileStore } from "./profile";
import { version } from "../../package.json";

/** `--lang`/`--home` must be known before commander parses, because help text is localized. */
function scanGlobalOptions(argv: string[]): GlobalOptions {
  const valueOf = (flag: string) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  return { lang: valueOf("--lang"), home: valueOf("--home"), json: argv.includes("--json") };
}

function createHost(argv: string[], environment: Environment): Host {
  const options = scanGlobalOptions(argv);
  const profile = new ProfileStore(loadShellConfig(options, environment).paths.profile);
  return new Host(environment, createTranslator(resolveLocale(options, environment, profile)));
}

export function createProgram(host: Host): Command {
  const { t, environment } = host;
  const program = new Command("falcon")
    .description(t("cmd.root"))
    .version(version, "-V, --version", t("opt.versionFlag"))
    .option("--json", t("opt.json"))
    .option("--lang <locale>", t("opt.lang"))
    .option("--home <dir>", t("opt.home"))
    .option("--no-color", t("opt.noColor"))
    .helpOption("-h, --help", t("opt.help"))
    .configureOutput({
      writeOut: (text) => environment.stdout.write(text),
      writeErr: (text) => environment.stderr.write(text),
    })
    .exitOverride()
    .showHelpAfterError()
    .addHelpText("after", `\n${t("help.exitCodes")}\n`);

  for (const register of [
    registerInit,
    registerDoctor,
    registerTeach,
    registerResume,
    registerRecord,
    registerImport,
    registerReview,
    registerPublish,
    registerTest,
    registerJudge,
    registerRun,
    registerExport,
    registerSkills,
    registerSessions,
    registerWorkspace,
    registerCleanup,
  ]) {
    register(program, host);
  }
  program.action(
    host.shell<[], object>(async (shell) => {
      if (!shell.prompt.interactive) return void program.outputHelp();
      await guidedFlow(shell);
    }),
  );
  return program;
}

/** Runs the CLI in-process and returns the exit code. Never calls `process.exit`. */
/** Runs the CLI in-process and returns the exit code. Never calls `process.exit`. */
export async function runCli(argv: string[], environment: Environment = processEnvironment()): Promise<ExitCodeValue> {
  try {
    const host = createHost(argv, environment);
    await createProgram(host).parseAsync(argv, { from: "user" });
    return host.exitCode;
  } catch (error) {
    // Command errors are reported by the Host; what reaches here is bad usage detected before any command ran.
    if (error instanceof CommanderError) return error.exitCode === 0 ? ExitCode.ok : ExitCode.usage;
    environment.stderr.write(`${describeError(error)}\n`);
    return exitCodeFor(error);
  }
}
