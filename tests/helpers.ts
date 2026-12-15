import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "@/infrastructure/config";
import type { AppContext } from "@/infrastructure/context";
import { openDatabase } from "@/infrastructure/db/client";
import { createProviders } from "@/infrastructure/providers";
import { createDevProviders } from "@/infrastructure/providers/dev";
import { LocalStorage } from "@/infrastructure/storage";
import { register, type Principal } from "@/modules/auth/service";

export interface TestEnv {
  ctx: AppContext;
  dispose(): Promise<void>;
}

/** Isolated in-memory PostgreSQL (PGlite) + temp storage. Uses the deterministic dev providers unless a Gateway key is given. */
export async function createTestEnv(overrides: Record<string, string> = {}): Promise<TestEnv> {
  const dir = await mkdtemp(join(tmpdir(), "backed-test-"));
  const config = loadConfig({
    FALCON_HOME: dir,
    UPLOAD_CHUNK_MB: "0.001",
    ...overrides,
  });
  const handle = await openDatabase("memory");
  const ctx: AppContext = { db: handle.db, storage: new LocalStorage(dir), providers: overrides.AI_GATEWAY_API_KEY ? createProviders(config) : createDevProviders(), config };
  return {
    ctx,
    dispose: async () => {
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

let counter = 0;

export async function newUser(ctx: AppContext, label = "u"): Promise<{ principal: Principal; token: string; email: string }> {
  counter += 1;
  const email = `${label}${counter}@example.test`;
  const r = await register(ctx, { email, name: label, password: "correct-horse-battery", workspaceName: `WS ${label}${counter}` });
  return {
    principal: { kind: "user", userId: r.user.id, workspaceId: r.workspaceId, role: "owner", readOnly: false },
    token: r.token,
    email,
  };
}
