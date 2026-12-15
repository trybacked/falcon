import { AppError } from "@/shared/errors";
import type { Shell } from "./runtime";

/** Fails early (before creating sessions or uploads) when the Gateway is not usable. */
export function requireGateway(shell: Shell): void {
  const { config, t } = shell;
  if (!config.AI_GATEWAY_API_KEY) throw new AppError("provider_unavailable", t("gateway.missingKey"));
  if (!config.EXTERNAL_PROCESSING_APPROVED) throw new AppError("provider_not_approved", t("gateway.notApproved"));
}
