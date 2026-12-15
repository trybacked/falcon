import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AppError } from "@/shared/errors";

/** Another live process owns the archive (exit code 6 in the CLI). */
export class ArchiveLockedError extends AppError {
  constructor(readonly pid: number) {
    super("conflict", `Un'altra istanza di Falcon sta usando l'archivio (pid ${pid}).`, { pid });
  }
}

interface LockInfo {
  pid: number;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(path: string): LockInfo | null {
  try {
    const info = JSON.parse(readFileSync(path, "utf8")) as Partial<LockInfo>;
    return typeof info.pid === "number" ? { pid: info.pid } : null;
  } catch {
    return null;
  }
}

/** Pid of the live process holding the archive, if any. */
export function lockHolder(path: string): number | null {
  const owner = readOwner(path);
  return owner && owner.pid !== process.pid && isAlive(owner.pid) ? owner.pid : null;
}

/**
 * The embedded database allows a single process per archive. The lock file names its owner so a
 * crashed run (stale pid) never blocks the next one. Returns the release function.
 */
export function acquireLock(path: string): () => void {
  const holder = lockHolder(path);
  if (holder !== null) throw new ArchiveLockedError(holder);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid: process.pid } satisfies LockInfo));
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.off("exit", release);
    if (readOwner(path)?.pid === process.pid) rmSync(path, { force: true });
  };
  process.once("exit", release);
  return release;
}
