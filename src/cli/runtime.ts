import { join } from "node:path";
import { loadConfig, type AppConfig } from "@/infrastructure/config";
import { openContext, type AppContext } from "@/infrastructure/context";
import { acquireLock } from "@/infrastructure/lock";
import { resolveLocalPrincipal } from "@/modules/auth/local";
import type { Principal } from "@/modules/auth/service";
import { readEnvFile, type EnvMap } from "./envFile";
import { UsageError } from "./errors";
import { createTranslator, isLocale, systemLocale, type Locale, type Translate } from "./i18n";
import { colorEnabled, Output } from "./output";
import { NonInteractivePrompter, TerminalPrompter, type Prompter } from "./prompt";
import { ProfileStore } from "./profile";

export interface GlobalOptions {
  json?: boolean;
  lang?: string;
  home?: string;
  /** Commander sets this to false for `--no-color`. */
  color?: boolean;
}

/** Process-level dependencies, injectable so the whole CLI can run in-process under test. */
export interface Environment {
  env: Record<string, string | undefined>;
  cwd: string;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream & { isTTY?: boolean };
  /** Replaces the terminal prompter (tests drive interactive flows with scripted answers). */
  prompter?: Prompter;
}

export function processEnvironment(): Environment {
  return { env: process.env, cwd: process.cwd(), stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
}

/** Everything a command needs that does not touch the archive. */
export interface Shell {
  environment: Environment;
  options: GlobalOptions;
  config: AppConfig;
  profile: ProfileStore;
  locale: Locale;
  t: Translate;
  out: Output;
  prompt: Prompter;
}

/** An open, locked archive. */
export interface Archive extends Shell {
  ctx: AppContext;
}

/** An open archive with its local owner resolved: what almost every command runs on. */
export interface Workspace extends Archive {
  principal: Principal;
}

/** Precedence: real environment > `.env` in the working directory > `<archive>/config.env`. */
function layeredEnv(environment: Environment, options: GlobalOptions): EnvMap {
  const base = { ...environment.env, ...(options.home ? { FALCON_HOME: options.home } : {}) } as Record<string, string | undefined>;
  const home = loadConfig(base).paths;
  const defined = Object.fromEntries(Object.entries(base).filter(([, v]) => v !== undefined)) as EnvMap;
  return { ...readEnvFile(home.env), ...readEnvFile(join(environment.cwd, ".env")), ...defined };
}

/** `--lang` > FALCON_LANG > saved preference > operating system language. */
export function resolveLocale(options: GlobalOptions, environment: Environment, profile: ProfileStore): Locale {
  const requested = options.lang ?? environment.env.FALCON_LANG;
  if (requested === undefined) return profile.read().locale ?? systemLocale();
  if (!isLocale(requested)) throw new UsageError(`--lang: it | en (${requested})`);
  return requested;
}

export function loadShellConfig(options: GlobalOptions, environment: Environment): AppConfig {
  return loadConfig(layeredEnv(environment, options));
}

export function createShell(options: GlobalOptions, environment: Environment = processEnvironment()): Shell {
  const config = loadShellConfig(options, environment);
  const profile = new ProfileStore(config.paths.profile);
  const locale = resolveLocale(options, environment, profile);
  const t = createTranslator(locale);
  const json = Boolean(options.json);
  const out = new Output({
    json,
    color: options.color !== false && colorEnabled(environment.stderr, environment.env),
    stdout: environment.stdout,
    stderr: environment.stderr,
  });
  const interactive = Boolean(environment.stdin.isTTY) && !json;
  const labels = { yes: t("prompt.yes"), no: t("prompt.no"), pick: t("prompt.pick") };
  const prompt =
    environment.prompter ??
    (interactive
      ? new TerminalPrompter(labels, environment.stdin, environment.stderr)
      : new NonInteractivePrompter((question) => t("prompt.needed", { question })));
  return { environment, options, config, profile, locale, t, out, prompt };
}

/** Opens the archive exclusively (one process at a time) and always releases it. */
export async function withArchive<T>(shell: Shell, run: (archive: Archive) => Promise<T>): Promise<T> {
  const release = acquireLock(shell.config.paths.lock);
  let open: Awaited<ReturnType<typeof openContext>> | undefined;
  try {
    open = await openContext(shell.config);
    return await run({ ...shell, ctx: open.ctx });
  } finally {
    await open?.close();
    release();
  }
}

/** Like `withArchive`, but requires `falcon init` to have been run. */
export function withWorkspace<T>(shell: Shell, run: (workspace: Workspace) => Promise<T>): Promise<T> {
  return withArchive(shell, async (archive) => {
    const principal = await resolveLocalPrincipal(archive.ctx, shell.profile.read().workspaceId);
    if (!principal) throw new UsageError(shell.t("error.notInitialized"));
    return run({ ...archive, principal });
  });
}
