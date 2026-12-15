import { and, eq, isNotNull, lt } from "drizzle-orm";
import { purgeAsset } from "@/modules/sessions/assets";
import { loadSession } from "@/modules/sessions/service";
import type { AppContext } from "../context";
import { assets } from "../db/schema";

/**
 * Deletes raw recordings (and derived frames) RECORDING_RETENTION_DAYS after processing.
 * Evidence is kept as an "unavailable" provenance record. Returns the number of recordings removed.
 */
export async function cleanupExpiredRecordings(ctx: AppContext, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - ctx.config.RECORDING_RETENTION_DAYS * 86_400_000);
  const expired = await ctx.db
    .select()
    .from(assets)
    .where(and(eq(assets.kind, "recording"), isNotNull(assets.processedAt), lt(assets.processedAt, cutoff)));
  for (const asset of expired) {
    const session = await loadSession(ctx.db, asset.workspaceId, asset.sessionId);
    await purgeAsset(ctx, session, asset);
  }
  return expired.length;
}
