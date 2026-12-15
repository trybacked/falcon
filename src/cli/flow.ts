import { existsSync } from "node:fs";
import { resolveLocalPrincipal } from "@/modules/auth/local";
import { importFiles } from "./commands/import";
import { initArchive } from "./commands/init";
import { publishSkill } from "./commands/publish";
import { exportSkill } from "./commands/export";
import { recordSession } from "./commands/record";
import { resumeSession } from "./commands/resume";
import { reviewSkill } from "./commands/review";
import { teachSkill } from "./commands/teach";
import { testSkill } from "./commands/test";
import { CancelledError, describeError } from "./errors";
import { withArchive, withWorkspace, type Shell, type Workspace } from "./runtime";

type Step = "teach" | "record" | "import" | "resume" | "review" | "publish" | "test" | "export" | "quit";

const STEPS: Step[] = ["teach", "record", "import", "resume", "review", "publish", "test", "export", "quit"];

/** Each menu entry runs the same code as the matching command, asking for whatever it needs. */
async function runStep(ws: Workspace, step: Exclude<Step, "quit">): Promise<void> {
  switch (step) {
    case "teach":
      return void (await teachSkill(ws, { mode: "explain" }));
    case "record":
      return void (await recordSession(ws, {}));
    case "import":
      return void (await importFiles(ws, { files: [await ws.prompt.ask(ws.t("flow.askFile"))] }));
    case "resume":
      return resumeSession(ws, {});
    case "review":
      return reviewSkill(ws, { format: "readable" });
    case "publish":
      return publishSkill(ws, {});
    case "test":
      return void (await testSkill(ws, {}));
    case "export":
      return exportSkill(ws, { format: "zip" });
    default: {
      const unreachable: never = step;
      return unreachable;
    }
  }
}

async function isInitialized(shell: Shell): Promise<boolean> {
  if (!existsSync(shell.config.paths.database)) return false;
  return withArchive(shell, async (archive) => (await resolveLocalPrincipal(archive.ctx, shell.profile.read().workspaceId)) !== null);
}

/** Interactive entry point (`falcon` with no arguments on a terminal): set up once, then a menu. */
export async function guidedFlow(shell: Shell): Promise<void> {
  const { out, prompt, t } = shell;
  if (!(await isInitialized(shell))) {
    out.note(t("flow.firstRun"));
    await initArchive(shell, {});
  }
  await withWorkspace(shell, async (ws) => {
    out.note(out.style.bold(t("flow.welcome")));
    for (;;) {
      const step = await prompt.choose(
        t("flow.menu"),
        STEPS.map((value) => ({ value, label: t(`flow.${value}`) })),
      );
      if (step === "quit") return;
      try {
        await runStep(ws, step);
      } catch (error) {
        if (error instanceof CancelledError) return;
        // A failed step must not end the session: show why and return to the menu.
        out.fail(describeError(error));
      }
    }
  });
}
