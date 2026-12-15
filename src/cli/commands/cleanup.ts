import type { Command } from "commander";
import { cleanupExpiredRecordings } from "@/infrastructure/worker/retention";
import type { Host } from "../host";
import type { Workspace } from "../runtime";

/** Deletes raw recordings (and their frames) past the retention period; the extracted evidence stays. */
export async function cleanup(ws: Workspace): Promise<void> {
  const removed = await cleanupExpiredRecordings(ws.ctx);
  ws.out.result({ removed, retentionDays: ws.config.RECORDING_RETENTION_DAYS }, () => ws.out.success(ws.t("cleanup.done", { n: removed, days: ws.config.RECORDING_RETENTION_DAYS })));
}

export function registerCleanup(program: Command, host: Host) {
  program.command("cleanup").description(host.t("cmd.cleanup")).action(host.workspace<[], object>((ws) => cleanup(ws)));
}
