import { describe, expect, it } from "vitest";
import {
  formatSwiftBarMenu,
  parseSwiftBarStatus,
  SWIFTBAR_DOCS_URL,
  scrubSwiftBarIdent,
  scrubSwiftBarText,
} from "../src/swiftbar-format.js";

const now = new Date("2026-11-23T12:00:00.000Z");

const onlineBody = {
  presence: {
    overall: "available",
    nodes: [{ node: "mini", state: "available", lastSeenAt: "2026-11-23T11:59:00.000Z" }],
  },
  nodes: [
    {
      node: "mini",
      state: "available",
      lastSeenAt: "2026-11-23T11:59:00.000Z",
      report: {
        node: "mini",
        mode: "auto",
        freeRamGb: 24.5,
        onBattery: false,
        userIdleSeconds: 12,
        modelsLoaded: [],
        modelsInstalled: ["llama3.2"],
        agentVersion: "0.0.0",
        sentAt: "2026-11-23T11:59:00.000Z",
      },
    },
  ],
  queue: { pending: 0, waking: 0, done: 3, expired: 0, held: 0 },
  waiting: [],
  topReason: null,
};

function menu(overrides: Parameters<typeof formatSwiftBarMenu>[0]) {
  return formatSwiftBarMenu({ now, ebbgateBin: "ebbgate", ...overrides });
}

describe("scrubSwiftBarText / Ident", () => {
  it("strips pipes, newlines and truncates", () => {
    expect(scrubSwiftBarText("hello|world\nfoo\tbar")).toBe("hello world foo bar");
    expect(scrubSwiftBarText("x".repeat(200)).length).toBe(80);
    expect(scrubSwiftBarIdent("run-1|evil;rm")).toBe("run-1evilrm");
  });
});

describe("parseSwiftBarStatus", () => {
  it("merges presence summary with full node reports", () => {
    const parsed = parseSwiftBarStatus(onlineBody);
    expect(parsed.overall).toBe("available");
    expect(parsed.nodes[0]).toMatchObject({
      node: "mini",
      state: "available",
      onBattery: false,
      userIdleSeconds: 12,
      freeRamGb: 24.5,
    });
  });

  it("survives malformed bodies", () => {
    expect(() => parseSwiftBarStatus(null)).not.toThrow();
    expect(() => parseSwiftBarStatus({ waiting: "x", nodes: 3 })).not.toThrow();
    expect(parseSwiftBarStatus({ queueDepth: 2 }).held).toBe(2);
  });
});

describe("formatSwiftBarMenu — online", () => {
  it("renders a compact available title with power and idle", () => {
    const text = menu({
      localMode: "auto",
      nodeId: "mini",
      dispatcher: { kind: "ok", body: onlineBody },
    });
    expect(text.split("\n")[0]).toBe("● available");
    expect(text).toContain("Presence: ● available");
    expect(text).toContain("Local mode: auto");
    expect(text).toContain("Node: mini");
    expect(text).toContain("Power: AC");
    expect(text).toContain("Idle: 12s");
    expect(text).toContain("Free RAM: 24.5 GB");
    expect(text).toContain("Dispatcher: up");
    expect(text).toContain("Waiting: nothing at the gate");
    expect(text).toContain("Active tiers: none held");
  });

  it("shows busy icon and queue badge when held > 0", () => {
    const body = {
      ...onlineBody,
      presence: { overall: "busy", nodes: [{ node: "mini", state: "busy", lastSeenAt: null }] },
      nodes: [
        {
          node: "mini",
          state: "busy",
          lastSeenAt: "2026-11-23T11:55:00.000Z",
          report: {
            ...(onlineBody.nodes[0]?.report ?? {}),
            onBattery: true,
            userIdleSeconds: 0,
            mode: "busy",
          },
        },
      ],
      queue: { pending: 2, waking: 0, done: 1, expired: 0, held: 2 },
      waiting: [
        {
          taskId: "run-1",
          agentId: "agent_inbox",
          tier: "private",
          since: "2026-11-23T11:00:00.000Z",
          code: "HELD_PRIVATE_MAC_BUSY",
          text: "held because it's private and your Mac is busy",
        },
        {
          taskId: "run-2",
          agentId: "agent_inbox",
          tier: "private",
          since: "2026-11-23T11:30:00.000Z",
          code: "HELD_PRIVATE_MAC_BUSY",
          text: "held because it's private and your Mac is busy",
        },
      ],
      topReason: {
        code: "HELD_PRIVATE_MAC_BUSY",
        text: "held because it's private and your Mac is busy",
        count: 2,
      },
    };
    const text = menu({
      localMode: "busy",
      nodeId: "mini",
      dispatcher: { kind: "ok", body },
    });
    expect(text.split("\n")[0]).toBe("◐ busy · 2");
    expect(text).toContain("Power: battery");
    expect(text).toContain("Held tiers: private");
    expect(text).toContain("Top reason: HELD_PRIVATE_MAC_BUSY (2)");
    expect(text).toContain("--run-1 · private · 1h");
    expect(text).toContain('bash="ebbgate" | param1="why" | param2="run-1"');
    expect(text).toContain("refresh=true");
  });

  it("shows offline / away state without a held badge when empty", () => {
    const body = {
      presence: {
        overall: "offline",
        nodes: [{ node: "mini", state: "offline", lastSeenAt: null }],
      },
      nodes: [{ node: "mini", state: "offline", lastSeenAt: null, report: null }],
      queue: { pending: 0, waking: 0, done: 0, expired: 0, held: 0 },
      waiting: [],
      topReason: null,
    };
    const text = menu({
      localMode: "auto",
      nodeId: "mini",
      dispatcher: { kind: "ok", body },
    });
    expect(text.split("\n")[0]).toBe("○ offline");
    expect(text).not.toMatch(/· 0/);
  });

  it("includes mode toggles, away/back, doctor and docs", () => {
    const text = menu({
      localMode: "auto",
      dispatcher: { kind: "ok", body: onlineBody },
    });
    expect(text).toContain('param1="busy" | param2="off"');
    expect(text).toContain('param1="busy" | param2="on"');
    expect(text).toContain('param1="busy" | param2="auto"');
    expect(text).toContain('param1="away"');
    expect(text).toContain('param1="back"');
    expect(text).toContain('param1="doctor"');
    expect(text).toContain(`href="${SWIFTBAR_DOCS_URL}"`);
  });
});

describe("formatSwiftBarMenu — privacy", () => {
  it("never leaks pipes or payload-looking text into the menu", () => {
    const body = {
      presence: { overall: "offline", nodes: [] },
      nodes: [],
      queue: { pending: 1, waking: 0, done: 0, expired: 0, held: 1 },
      waiting: [
        {
          taskId: "run|1;rm -rf",
          agentId: "agent\ninbox",
          tier: "private",
          since: "2026-11-23T11:00:00.000Z",
          code: "HELD_PRIVATE_MAC_OFFLINE",
          text: "held | because\npayload: SECRET_SHOULD_NOT_WIDEN",
        },
      ],
      topReason: {
        code: "HELD_PRIVATE_MAC_OFFLINE",
        text: "top | reason\nwith\nnewlines",
        count: 1,
      },
    };
    const text = menu({
      localMode: "auto",
      dispatcher: { kind: "ok", body },
    });
    const displayLines = text
      .split("\n")
      .filter((l) => !l.includes(" bash=") && !l.includes(" href="));
    for (const line of displayLines) {
      // SwiftBar uses | only on action / link lines; display lines must not.
      expect(line.includes("|"), line).toBe(false);
    }
    expect(text).toContain("run1rm-rf"); // ident scrubbed
    expect(text).toContain("held because payload: SECRET_SHOULD_NOT_WIDEN");
    expect(text).not.toContain("\npayload");
  });

  it("caps waiting rows and notes the remainder", () => {
    const waiting = Array.from({ length: 8 }, (_, i) => ({
      taskId: `run-${i}`,
      agentId: "agent_inbox",
      tier: "private",
      since: "2026-11-23T11:00:00.000Z",
      code: "HELD_PRIVATE_MAC_OFFLINE",
      text: "held",
    }));
    const text = menu({
      localMode: "auto",
      dispatcher: {
        kind: "ok",
        body: {
          presence: { overall: "offline", nodes: [] },
          queue: { pending: 8, waking: 0, done: 0, expired: 0, held: 8 },
          waiting,
          topReason: { code: "HELD_PRIVATE_MAC_OFFLINE", text: "held", count: 8 },
        },
      },
    });
    expect(text.split("\n")[0]).toBe("○ offline · 8");
    expect(text).toContain("--run-0");
    expect(text).toContain("--run-4");
    expect(text).not.toContain("--run-5");
    expect(text).toContain("… and 3 more");
  });
});

describe("formatSwiftBarMenu — stopped / error", () => {
  it("renders a clear stopped title when the dispatcher is unreachable", () => {
    const text = menu({
      localMode: "auto",
      nodeId: "mini",
      dispatcher: { kind: "stopped" },
    });
    expect(text.split("\n")[0]).toBe("○ ebbgate stopped");
    expect(text).toContain("Dispatcher: stopped (unreachable)");
    expect(text).toContain('param1="serve"');
    expect(text).toContain('param1="doctor"');
    expect(text).toContain("refresh=true");
  });

  it("distinguishes no-secret and unauthorized", () => {
    expect(menu({ localMode: "auto", dispatcher: { kind: "no-secret" } })).toContain(
      "Dispatcher: skipped (no EG_PAPERCLIP_SECRET)",
    );
    expect(menu({ localMode: "auto", dispatcher: { kind: "unauthorized" } })).toContain(
      "Dispatcher: up (auth failed",
    );
  });

  it("never throws on error kind with odd messages", () => {
    const text = menu({
      localMode: "auto",
      dispatcher: { kind: "error", message: "boom|line\ntwo" },
    });
    expect(text.split("\n")[0]).toBe("○ ebbgate stopped");
    expect(text).toContain("Dispatcher: error (boom line two)");
  });
});
