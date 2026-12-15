import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** Walks up from this file (source tree or bundled `dist/`) to the directory holding package.json. */
function findPackageRoot(start: string): string {
  let dir = start;
  while (!existsSync(join(dir, "package.json"))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error("Pacchetto Falcon non trovato");
    dir = parent;
  }
  return dir;
}

const root = findPackageRoot(__dirname);

export const packagePath = (...segments: string[]) => join(root, ...segments);
