import { randomBytes } from "node:crypto";

export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function shortId(prefix: string): string {
  return `${prefix}${randomBytes(4).toString("hex")}`;
}
