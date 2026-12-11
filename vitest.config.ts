import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Test workspace packages from source, so tests never depend on a prior build.
    alias: {
      "@ebbgate/core": fileURLToPath(new URL("./packages/core/src/index.ts", import.meta.url)),
      "@ebbgate/agent": fileURLToPath(new URL("./packages/agent/src/index.ts", import.meta.url)),
      "@ebbgate/dispatcher/demo": fileURLToPath(
        new URL("./packages/dispatcher/src/demo-scenario.ts", import.meta.url),
      ),
      "@ebbgate/dispatcher/try": fileURLToPath(
        new URL("./packages/dispatcher/src/try-scenario.ts", import.meta.url),
      ),
      "@ebbgate/dispatcher/start": fileURLToPath(
        new URL("./packages/dispatcher/src/start.ts", import.meta.url),
      ),
      "@ebbgate/dispatcher": fileURLToPath(
        new URL("./packages/dispatcher/src/index.ts", import.meta.url),
      ),
      "@ebbgate/cli": fileURLToPath(new URL("./packages/cli/src/index.ts", import.meta.url)),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    environment: "node",
  },
});
