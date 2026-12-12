import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/demo-scenario.ts", "src/try-scenario.ts", "src/start.ts"],
  format: ["esm"],
  clean: true,
  // Leave sqlite out of the bundle; scripts/fix-node-sqlite-imports.mjs restores
  // the `node:` prefix esbuild strips (bare `sqlite` does not resolve on Node).
  external: ["@ebbgate/core", "pino", "node:sqlite", "sqlite"],
  onSuccess: "node ../../scripts/fix-node-sqlite-imports.mjs dist",
});
