import type { Decision, TaskContext } from "@ebbgate/core";
import { afterEach, describe, expect, it } from "vitest";
import { ebbgateHints, forwardToRunner } from "../src/services/runner.js";
import {
  config,
  type Harness,
  harness,
  postPresence,
  postRun,
} from "./privacy-guarantee/harness.js";

const task: Pick<TaskContext, "intensity" | "role"> = { intensity: "heavy", role: "finance" };

function localDecision(): Decision {
  return {
    action: "local",
    node: "studio",
    priority: "normal",
    model: "qwen2.5:72b",
    reason: "rule #1 -> local on studio",
    rule: 1,
    why: {
      code: "RUN_LOCAL_SPILLOVER",
      text: "running on a stronger local node",
      tier: "private",
      presence: "available",
      rule: 1,
      intensity: "heavy",
      node: "studio",
    },
  };
}

function captureFetch() {
  const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const fn: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fn, calls };
}

describe("ebbgate placement hint headers", () => {
  it("derives model/intensity/role/decision from a local decision", () => {
    expect(ebbgateHints(task, localDecision(), { mode: "two-axis" })).toEqual({
      model: "qwen2.5:72b",
      intensity: "heavy",
      role: "finance",
      decision: "RUN_LOCAL_SPILLOVER",
    });
  });

  it("returns no hints in presence-only mode", () => {
    expect(ebbgateHints(task, localDecision(), { mode: "presence-only" })).toEqual({});
    expect(ebbgateHints(task, localDecision(), undefined)).toEqual({});
  });

  it("omits model on a defer decision but keeps the reason code", () => {
    const defer: Decision = {
      action: "defer",
      reason: "held",
      notify: true,
      rule: "default",
      why: {
        code: "HELD_PRIVATE_NO_CAPABLE_NODE",
        text: "held",
        tier: "private",
        presence: "offline",
        rule: "default",
        intensity: "heavy",
      },
    };
    expect(ebbgateHints(task, defer, { mode: "two-axis" })).toEqual({
      intensity: "heavy",
      role: "finance",
      decision: "HELD_PRIVATE_NO_CAPABLE_NODE",
    });
  });

  it("sends the hints as x-ebbgate-* headers and forwards the body unchanged", async () => {
    const { fn, calls } = captureFetch();
    const body = { runId: "r1", agentId: "payroll-agent", task: "secret text" };
    const headers = new Headers({ authorization: "Bearer node-token" });
    await forwardToRunner("http://studio.invalid:8787/run", body, headers, fn, {
      timeoutMs: 1_000,
      idempotencyKey: "ebbgate-run-r1",
      ...ebbgateHints(task, localDecision(), { mode: "two-axis" }),
    });
    const call = calls[0];
    expect(call?.url).toBe("http://studio.invalid:8787/run");
    expect(call?.body).toEqual(body);
    expect(call?.headers["x-ebbgate-model"]).toBe("qwen2.5:72b");
    expect(call?.headers["x-ebbgate-intensity"]).toBe("heavy");
    expect(call?.headers["x-ebbgate-role"]).toBe("finance");
    expect(call?.headers["x-ebbgate-decision"]).toBe("RUN_LOCAL_SPILLOVER");
    expect(call?.headers["idempotency-key"]).toBe("ebbgate-run-r1");
  });

  it("never forwards the dispatcher secret to the cloud runner", async () => {
    const { fn, calls } = captureFetch();
    await forwardToRunner(
      "http://cloud.invalid/paperclip",
      { runId: "r1", agentId: "research" },
      new Headers({ authorization: "Bearer shared-secret" }),
      fn,
      {
        timeoutMs: 1_000,
        forwardAuthorization: false,
        ...ebbgateHints({ intensity: "heavy" }, localDecision(), { mode: "two-axis" }),
      },
    );
    expect(calls[0]?.headers.authorization).toBeUndefined();
  });

  it("omits a header-unsafe role instead of throwing, and still dispatches", async () => {
    for (const role of ["财务", "finance\nteam", "a\rb", "a\0b"]) {
      const { fn, calls } = captureFetch();
      await forwardToRunner(
        "http://studio.invalid:8787/run",
        { runId: "r1", agentId: "payroll-agent" },
        new Headers(),
        fn,
        {
          timeoutMs: 1_000,
          ...ebbgateHints({ intensity: "heavy", role }, localDecision(), { mode: "two-axis" }),
        },
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]?.headers["x-ebbgate-role"]).toBeUndefined();
      // The safe hints still go out.
      expect(calls[0]?.headers["x-ebbgate-intensity"]).toBe("heavy");
    }
  });
});

describe("presence-only mode sends no placement hint headers", () => {
  let h: Harness | undefined;
  afterEach(() => h?.close());

  it("a dispatched /run carries none of the x-ebbgate-* placement headers", async () => {
    h = harness(config());
    await postPresence(h, "mini");
    const body = {
      runId: "hdr-1",
      agentId: "agent_inbox",
      intensity: "heavy",
      context: {
        taskId: "issue-hdr-1",
        companyId: "company-test",
        wakeReason: "issue_assigned",
        labels: [],
      },
    };
    const res = await postRun(h, body);
    expect(res.status).toBe(200);
    const local = h.net.toLocal();
    expect(local).toHaveLength(1);
    const headers = local[0]?.headers ?? {};
    for (const name of [
      "x-ebbgate-model",
      "x-ebbgate-intensity",
      "x-ebbgate-role",
      "x-ebbgate-decision",
    ]) {
      expect(headers[name]).toBeUndefined();
    }
    // The forwarded body is byte-identical (no field injected/removed).
    expect(local[0]?.body).toEqual(body);
  });
});
