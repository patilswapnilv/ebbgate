import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/cli.ts"],
  format: ["esm"],
  clean: true,
  external: ["node:sqlite", "sqlite"],
  onSuccess: "node ../../scripts/fix-node-sqlite-imports.mjs dist",
});
