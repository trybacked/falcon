import { CommanderError } from "commander";
import { ZodError } from "zod";
import { ArchiveLockedError } from "@/infrastructure/lock";
import { AppError, type ErrorCode } from "@/shared/errors";

/** Stable process exit codes, documented in the README. */
export const ExitCode = {
  ok: 0,
  failure: 1,
  usage: 2,
  setup: 3,
  notFound: 4,
  conflict: 5,
  busy: 6,
  cancelled: 130,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

/** Wrong or missing arguments/input (also raised when a prompt would be needed without a TTY). */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** The user interrupted an interactive step (Ctrl+C / Ctrl+D). */
export class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

const BY_APP_CODE: Record<ErrorCode, ExitCodeValue> = {
  bad_request: ExitCode.usage,
  validation_failed: ExitCode.conflict,
  unauthenticated: ExitCode.failure,
  forbidden: ExitCode.failure,
  not_found: ExitCode.notFound,
  conflict: ExitCode.conflict,
  payload_too_large: ExitCode.usage,
  unsupported_media_type: ExitCode.usage,
  rate_limited: ExitCode.failure,
  provider_unavailable: ExitCode.setup,
  provider_not_approved: ExitCode.setup,
  internal: ExitCode.failure,
};

export function exitCodeFor(error: unknown): ExitCodeValue {
  if (error instanceof CancelledError) return ExitCode.cancelled;
  if (error instanceof ArchiveLockedError) return ExitCode.busy;
  if (error instanceof UsageError || error instanceof ZodError) return ExitCode.usage;
  if (error instanceof CommanderError) return error.exitCode === 0 ? ExitCode.ok : ExitCode.usage;
  if (error instanceof AppError) return BY_APP_CODE[error.code];
  return ExitCode.failure;
}

/** One human-readable line for any thrown value. */
export function describeError(error: unknown): string {
  if (error instanceof ZodError) return error.issues.map((i) => i.message).join("; ");
  return error instanceof Error ? error.message : String(error);
}
