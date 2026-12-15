import { build } from "esbuild";
import { chmodSync } from "node:fs";

// Native/WASM-backed packages stay external: they resolve their own assets from node_modules.
await build({
  entryPoints: ["src/cli/main.ts"],
  outfile: "dist/falcon.cjs",
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  external: ["@electric-sql/pglite", "unpdf"],
  banner: { js: "#!/usr/bin/env node" },
  sourcemap: true,
  logLevel: "info",
});

chmodSync("dist/falcon.cjs", 0o755);
