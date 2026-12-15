import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";

/** Private blob storage. Keys are opaque, server-generated paths; callers never pass user input. */
export interface Storage {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  size(key: string): Promise<number | null>;
  stream(key: string, range?: { start: number; end: number }): Readable;
  /** Concatenates stored objects into `destKey`; returns resulting size. */
  concat(sourceKeys: string[], destKey: string): Promise<number>;
  delete(key: string): Promise<void>;
  deletePrefix(prefix: string): Promise<void>;
  /** Absolute filesystem path for external tools (FFmpeg). Object-storage adapters download to a temp file. */
  localPath(key: string): Promise<string>;
}

export class LocalStorage implements Storage {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    const full = resolve(this.root, key);
    if (full !== this.root && !full.startsWith(this.root + sep)) throw new Error("Invalid storage key");
    return full;
  }

  async put(key: string, data: Buffer) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, data);
  }

  get(key: string) {
    return readFile(this.path(key));
  }

  async size(key: string) {
    try {
      return (await stat(this.path(key))).size;
    } catch {
      return null;
    }
  }

  stream(key: string, range?: { start: number; end: number }) {
    return createReadStream(this.path(key), range);
  }

  async concat(sourceKeys: string[], destKey: string) {
    const dest = this.path(destKey);
    await mkdir(dirname(dest), { recursive: true });
    const out = createWriteStream(dest);
    try {
      for (const key of sourceKeys) {
        await pipeline(createReadStream(this.path(key)), out, { end: false });
      }
    } finally {
      await new Promise<void>((done) => out.end(done));
    }
    return (await stat(dest)).size;
  }

  async delete(key: string) {
    await rm(this.path(key), { force: true });
  }

  async deletePrefix(prefix: string) {
    await rm(this.path(prefix), { recursive: true, force: true });
  }

  async localPath(key: string) {
    return this.path(key);
  }
}
