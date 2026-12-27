/**
 * Privacy guarantee for the proxy control plane: prompts, provider keys and
 * dispatcher/client tokens never appear in `/api/proxy/spend`,
 * `/api/proxy/events`, `/events` or the stop/resume responses.
 */
import { describe, expect, it } from "vitest";
import {
  CLIENT_TOKEN,
  chatPayload,
  controlHarness,
  jsonRequest,
  OPENAI_KEY,
  postChat,
  readSse,
  SHARED_SECRET,
  sseEvents,
} from "../proxy/control-helpers.js";

const PROMPT_MARKER = "PROMPT_MARKER_SECRET_STRING_DO_NOT_LEAK";

function assertClean(text: string): void {
  expect(text).not.toContain(PROMPT_MARKER);
  expect(text).not.toContain(OPENAI_KEY);
  expect(text).not.toContain(CLIENT_TOKEN);
  expect(text).not.toContain(SHARED_SECRET);
}

describe("proxy control-plane privacy", () => {
  it("never leaks prompts, provider keys or tokens into control responses", async () => {
    const h = controlHarness();
    try {
      // A private request is rerouted to the local fallback; an internal request
      // reaches the hosted provider (and would carry its key upstream).
      await postChat(
        h,
        chatPayload({ messages: [{ role: "user", content: PROMPT_MARKER }] }),
        CLIENT_TOKEN,
        { "x-ebbgate-privacy": "private" },
      );
      await postChat(
        h,
        chatPayload({ messages: [{ role: "user", content: PROMPT_MARKER }] }),
        CLIENT_TOKEN,
      );

      const spend = await jsonRequest(h, "GET", "/api/proxy/spend");
      expect(spend.status).toBe(200);
      const spendBody = (await spend.json()) as {
        tokens: unknown;
        reserve: unknown;
        pricing: unknown;
      };
      assertClean(JSON.stringify(spendBody));
      // The new additive fields are present and carry counters/config only.
      expect(spendBody.tokens).toBeDefined();
      expect(spendBody.reserve).toBeDefined();
      expect(spendBody.pricing).toBeDefined();
      assertClean(JSON.stringify(spendBody.tokens));
      assertClean(JSON.stringify(spendBody.reserve));
      assertClean(JSON.stringify(spendBody.pricing));

      const spendOnce = await jsonRequest(h, "GET", "/api/proxy/spend");
      assertClean(JSON.stringify(await spendOnce.json()));

      const proxyEvents = await jsonRequest(h, "GET", "/api/proxy/events?cursor=0");
      const completedTwice = (t: string): boolean =>
        (t.match(/event: proxy\.request\.completed/g)?.length ?? 0) >= 2;
      const proxyText = await readSse(proxyEvents, completedTwice);
      expect(sseEvents(proxyText).filter((e) => e.type === "proxy.request.completed")).toHaveLength(
        2,
      );
      assertClean(proxyText);

      const allEvents = await jsonRequest(h, "GET", "/events?cursor=0");
      const allText = await readSse(allEvents, completedTwice);
      expect(sseEvents(allText).filter((e) => e.type === "proxy.request.completed")).toHaveLength(
        2,
      );
      assertClean(allText);

      const stop = await jsonRequest(h, "POST", "/api/proxy/stop", { body: { mode: "abort" } });
      assertClean(JSON.stringify(await stop.json()));

      const resume = await jsonRequest(h, "POST", "/api/proxy/resume", { body: {} });
      assertClean(JSON.stringify(await resume.json()));
    } finally {
      h.close();
    }
  });

  it("rejects unauthenticated control reads with 401 and no proxy data", async () => {
    const h = controlHarness();
    try {
      await postChat(h, chatPayload({ messages: [{ role: "user", content: PROMPT_MARKER }] }));

      const noToken = await jsonRequest(h, "GET", "/api/proxy/spend", { token: null });
      expect(noToken.status).toBe(401);
      const noTokenText = JSON.stringify(await noToken.json());
      assertClean(noTokenText);
      expect(noTokenText).not.toContain("today");

      const unknown = await jsonRequest(h, "GET", "/api/proxy/spend", { token: "unknown-token" });
      expect(unknown.status).toBe(401);

      const eventsNoToken = await jsonRequest(h, "GET", "/api/proxy/events", { token: null });
      expect(eventsNoToken.status).toBe(401);
      await eventsNoToken.body?.cancel();
    } finally {
      h.close();
    }
  });
});
