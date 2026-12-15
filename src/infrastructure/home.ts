import { homedir } from "node:os";
import { join } from "node:path";

/** Per-user data directory following each platform's convention. Overridable with FALCON_HOME. */
export function defaultHome(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  switch (platform) {
    case "win32":
      return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Falcon");
    case "darwin":
      return join(home, "Library", "Application Support", "Falcon");
    default:
      return join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "falcon");
  }
}

/** Layout of the local archive. Everything Falcon stores lives under `root`. */
export function archivePaths(root: string) {
  return {
    root,
    database: join(root, "pgdata"),
    storage: join(root, "storage"),
    recordings: join(root, "recordings"),
    env: join(root, "config.env"),
    profile: join(root, "profile.json"),
    lock: join(root, "falcon.lock"),
  };
}

export type ArchivePaths = ReturnType<typeof archivePaths>;
