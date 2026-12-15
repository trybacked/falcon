import type { AppConfig } from "./config";
import { openDatabase, type Db } from "./db/client";
import { createProviders, type Providers } from "./providers";
import { LocalStorage, type Storage } from "./storage";

/** Everything services need. Passed explicitly so tests can build isolated contexts. */
export interface AppContext {
  db: Db;
  storage: Storage;
  providers: Providers;
  config: AppConfig;
}

export interface OpenContext {
  ctx: AppContext;
  close(): Promise<void>;
}

/** Opens the local archive described by `config` (database + files + Gateway providers). */
export async function openContext(config: AppConfig): Promise<OpenContext> {
  const handle = await openDatabase(config.paths.database);
  const ctx: AppContext = { db: handle.db, storage: new LocalStorage(config.paths.storage), providers: createProviders(config), config };
  return { ctx, close: handle.close };
}
