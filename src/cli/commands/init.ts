import { existsSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { ensureLocalProfile } from "@/modules/auth/local";
import { writeEnvFile, type EnvMap } from "../envFile";
import { UsageError } from "../errors";
import type { Host } from "../host";
import { LOCALES, type Locale } from "../i18n";
import { resolvePath } from "../input";
import { withArchive, type Shell } from "../runtime";

export interface InitInput {
  apiKey?: string;
  model?: string;
  approveExternal?: boolean;
  name?: string;
  workspace?: string;
  legacy?: string;
}

/** Copies an old `.data` directory next to the new archive. Never overwrites and never deletes the source. */
async function importLegacy(shell: Shell, source: string) {
  const { paths } = shell.config;
  const from = resolvePath(shell, source);
  if (!existsSync(join(from, "pgdata"))) throw new UsageError(shell.t("init.legacyMissing", { dir: from }));
  if (existsSync(paths.database)) {
    shell.out.warn(shell.t("init.legacySkipped"));
    return;
  }
  await cp(join(from, "pgdata"), paths.database, { recursive: true });
  if (existsSync(join(from, "storage"))) await cp(join(from, "storage"), paths.storage, { recursive: true });
  shell.out.success(shell.t("init.legacyImported", { dir: from }));
}

async function askLocale(shell: Shell): Promise<Locale> {
  if (shell.options.lang || shell.profile.read().locale || !shell.prompt.interactive) return shell.locale;
  return shell.prompt.choose(
    shell.t("init.chooseLanguage"),
    LOCALES.map((value) => ({ value, label: value === "it" ? "Italiano" : "English" })),
  );
}

/** Settings that must be persisted: the key only when it did not already come from the environment. */
async function collectSettings(shell: Shell, input: InitInput): Promise<EnvMap> {
  const { config, prompt, t } = shell;
  const settings: EnvMap = {};
  let key = input.apiKey ?? config.AI_GATEWAY_API_KEY;
  if (!key && prompt.interactive) key = (await prompt.ask(t("init.askKey"), { secret: true })) || undefined;
  if (key && key !== config.AI_GATEWAY_API_KEY) settings.AI_GATEWAY_API_KEY = key;
  if (input.model) settings.AI_MODEL = input.model;
  if (key && !config.EXTERNAL_PROCESSING_APPROVED) {
    const approved = input.approveExternal ?? (prompt.interactive ? await prompt.confirm(t("init.askConsent"), false) : false);
    if (approved) settings.EXTERNAL_PROCESSING_APPROVED = "true";
  }
  return settings;
}

export async function initArchive(shell: Shell, input: InitInput): Promise<void> {
  const { config, out, t } = shell;
  await mkdir(config.paths.root, { recursive: true });
  if (input.legacy) await importLegacy(shell, input.legacy);

  const locale = await askLocale(shell);
  shell.profile.update({ locale });
  const settings = await collectSettings(shell, input);
  if (Object.keys(settings).length) writeEnvFile(config.paths.env, settings);

  const principal = await withArchive(shell, (archive) =>
    ensureLocalProfile(archive.ctx, {
      name: input.name ?? userInfo().username,
      workspaceName: input.workspace ?? t("init.defaultWorkspace"),
    }),
  );
  shell.profile.update({ workspaceId: principal.workspaceId });

  const hasKey = Boolean(settings.AI_GATEWAY_API_KEY ?? config.AI_GATEWAY_API_KEY);
  const approved = settings.EXTERNAL_PROCESSING_APPROVED === "true" || config.EXTERNAL_PROCESSING_APPROVED;
  out.result({ home: config.paths.root, workspaceId: principal.workspaceId, locale, gatewayKey: hasKey, externalProcessingApproved: approved }, (data) => {
    out.success(t("init.ready", { home: data.home }));
    if (!hasKey) out.warn(t("gateway.missingKey"));
    else if (!approved) out.warn(t("gateway.notApproved"));
    out.line(t("init.next"));
  });
}

export function registerInit(program: Command, host: Host) {
  program
    .command("init")
    .description(host.t("cmd.init"))
    .option("--api-key <key>", host.t("opt.apiKey"))
    .option("--model <model>", host.t("opt.model"))
    .option("--approve-external", host.t("opt.approveExternal"))
    .option("--name <name>", host.t("opt.name"))
    .option("--workspace <name>", host.t("opt.workspaceName"))
    .option("--legacy <dir>", host.t("opt.legacy"))
    .action(host.shell<[], InitInput>((shell, _args, options) => initArchive(shell, options)));
}
