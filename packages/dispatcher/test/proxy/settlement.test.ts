import { afterEach, describe, expect, it } from "vitest";
import type { KeyResolver } from "../../src/proxy/keys.js";
import { callChat, chatBody, makeProxy, recordingFetch } from "./helpers.js";

function orphanedReservations(db: ReturnType<typeof makeProxy>["db"]): string[] {
  const rows = db
    .prepare(
      `SELECT run_id FROM spend_ledger WHERE kind='estimated' AND run_id LIKE 'proxy:%'
       EXCEPT SELECT run_id FROM spend_ledger WHERE kind='actual'`,
    )
    .all() as Array<{ run_id: string }>;
  return rows.map((r) => r.run_id);
}

function erroringSse(): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
      controller.error(new Error("upstream stream broke"));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function erroringJson(): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"choices":['));
      controller.error(new Error("connection reset"));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("proxy: reservation settlement", () => {
  const closers: Array<() => void> = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("settles a reservation when the upstream stream errors mid-way", async () => {
    const net = recordingFetch(() => erroringSse());
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody({ stream: true }));
    await res.text().catch(() => {});
    await new Promise((r) => setTimeout(r, 20));

    expect(orphanedReservations(proxy.db)).toHaveLength(0);
    const row = proxy.db.prepare("SELECT outcome FROM proxy_requests").get() as {
      outcome: string;
    };
    expect(row.outcome).toBe("upstream_error");
  });

  it("settles a reservation when a non-streaming body errors while reading", async () => {
    const net = recordingFetch(() => erroringJson());
    const proxy = makeProxy({ fetch: net.fn });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(502);
    await new Promise((r) => setTimeout(r, 10));

    expect(orphanedReservations(proxy.db)).toHaveLength(0);
    const row = proxy.db.prepare("SELECT outcome FROM proxy_requests").get() as {
      outcome: string;
    };
    expect(row.outcome).toBe("upstream_error");
  });

  it("settles a reservation when key resolution throws", async () => {
    const keyResolver: KeyResolver = {
      resolve: async () => {
        throw new Error("keychain exploded");
      },
      clearCache: () => {},
    };
    const net = recordingFetch();
    const proxy = makeProxy({ fetch: net.fn, keyResolver });
    closers.push(() => proxy.db.close());

    const res = await callChat(proxy, chatBody());
    expect(res.status).toBe(502);
    await new Promise((r) => setTimeout(r, 10));

    expect(net.sent).toHaveLength(0);
    expect(orphanedReservations(proxy.db)).toHaveLength(0);
    const row = proxy.db.prepare("SELECT outcome FROM proxy_requests").get() as {
      outcome: string;
    };
    expect(row.outcome).toBe("upstream_error");
  });
});
