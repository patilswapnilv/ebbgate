import { describe, expect, it } from "vitest";
import { createLogger, createPrettyDestination } from "../src/logger.js";

describe("pretty logs", () => {
  it("formats pino lines for a person and still redacts secrets", () => {
    const lines: string[] = [];
    const log = createLogger(
      "info",
      createPrettyDestination((l) => lines.push(l)),
    );
    log.info({ host: "127.0.0.1", port: 8790, token: "node-token-SECRET-0123" }, "listening");
    log.warn({ err: new Error("boom"), note: "two words" }, "tick failed");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^\d\d:\d\d:\d\d INFO {2}listening host=127\.0\.0\.1 port=8790 token=\[Redacted\]$/,
    );
    expect(lines[1]).toMatch(/WARN {2}tick failed err="boom" note="two words"$/);
    expect(lines.join("\n")).not.toContain("SECRET");
  });
});
