import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type EnvMap = Record<string, string>;

const unquote = (value: string) =>
  (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")) ? value.slice(1, -1) : value;

export function parseEnv(text: string): EnvMap {
  const entries: EnvMap = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    entries[trimmed.slice(0, eq).trim()] = unquote(trimmed.slice(eq + 1).trim());
  }
  return entries;
}

export function readEnvFile(path: string): EnvMap {
  return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
}

/** Merges `updates` into the file, keeping existing keys. The file is private to the user (secrets). */
export function writeEnvFile(path: string, updates: EnvMap): void {
  const merged = { ...readEnvFile(path), ...updates };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${Object.entries(merged).map(([k, v]) => `${k}=${v}`).join("\n")}\n`, { mode: 0o600 });
  // `mode` only applies on creation; tighten an existing file too (no-op on Windows).
  chmodSync(path, 0o600);
}
