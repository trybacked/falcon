import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { packagePath } from "../packageRoot";
import * as schema from "./schema";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface DbHandle {
  db: Db;
  close(): Promise<void>;
}

/** Opens the embedded PostgreSQL at `directory` (or in memory) and applies pending migrations. */
export async function openDatabase(directory: string | "memory"): Promise<DbHandle> {
  let client: PGlite;
  if (directory === "memory") {
    client = new PGlite();
  } else {
    mkdirSync(dirname(directory), { recursive: true });
    client = new PGlite(directory);
  }
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: packagePath("drizzle") });
  return { db, close: () => client.close() };
}

export { schema };
