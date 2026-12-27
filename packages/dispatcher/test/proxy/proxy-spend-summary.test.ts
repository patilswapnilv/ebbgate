import { describe, expect, it } from "vitest";
import { proxySpendAgentId } from "../../src/proxy/store.js";
import { recordSpend } from "../../src/services/budgets.js";
import {
  CLIENT_TOKEN,
  chatPayload,
  controlHarness,
  jsonRequest,
  OPENAI_KEY,
  postChat,
} from "./control-helpers.js";

const MARKER = "PRIVATE_PROMPT_MARKER_DO_NOT_LEAK";

function seedPaid(
  h: ReturnType<typeof controlHarness>,
  costUsd: number,
  project = "agentbar",
): void {
  recordSpend(h.db, {
    runId: `proxy:seed-${project}-${costUsd}`,
    agentId: proxySpendAgentId(project),
    provider: "openai",
    target: "paid",
    kind: "actual",
    tokensIn: 100,
    tokensOut: 50,
    costUsd,
    createdAt: new Date("2026-12-20T12:00:00.000Z").toISOString(),
  });
}

describe("GET /api/proxy/spend", () => {
  it("summarises totals, breakdowns and recent rows", async () => {
    const h = controlHarness();
    try {
      await postChat(h, chatPayload({ messages: [{ role: "user", content: MARKER }] }));
      await postChat(h, chatPayload({ model: "llama3.2" }));
      await jsonRequest(h, "POST", "/api/proxy/stop", { body: {} });
      await postChat(h, chatPayload());
      await jsonRequest(h, "POST", "/api/proxy/resume", { body: {} });

      const res = await jsonRequest(h, "GET", "/api/proxy/spend");
      expect(res.status).toBe(200);
      const text = JSON.stringify(await res.clone().json());
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain(OPENAI_KEY);

      const body = (await res.json()) as {
        today: { requests: number; ok: number; blocked: number; errors: number };
        month: { requests: number };
        byProvider: Array<{ provider: string }>;
        byModel: Array<{ model: string }>;
        byLocation: { local: { requests: number }; hosted: { requests: number } };
        recent: Array<{ id: string; project: string; outcome: string; costSource: string }>;
        projects: Array<{ project: string }>;
      };
      expect(body.today.requests).toBe(3);
      expect(body.today.ok).toBe(2);
      expect(body.today.blocked).toBe(1);
      expect(body.today.errors).toBe(0);
      expect(body.month.requests).toBe(3);
      expect(body.byProvider.map((p) => p.provider)).toContain("openai");
      expect(body.byModel.map((m) => m.model)).toContain("gpt-4o-mini");
      expect(body.byLocation.local.requests).toBe(1);
      expect(body.byLocation.hosted.requests).toBeGreaterThanOrEqual(2);
      expect(body.recent.length).toBe(3);
      expect(body.projects.map((p) => p.project)).toContain("agentbar");
    } finally {
      h.close();
    }
  });

  it("filters by project, since and validates query parameters", async () => {
    const h = controlHarness();
    try {
      await postChat(h, chatPayload());
      await postChat(h, chatPayload(), CLIENT_TOKEN);
      const filtered = await jsonRequest(h, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await filtered.json()) as { filter: { project: string; since: null } };
      expect(body.filter.project).toBe("agentbar");

      const badProject = await jsonRequest(h, "GET", "/api/proxy/spend?project=BAD");
      expect(badProject.status).toBe(400);
      expect(await badProject.json()).toEqual({ error: "invalid project" });

      const badSince = await jsonRequest(h, "GET", "/api/proxy/spend?since=not-a-date");
      expect(badSince.status).toBe(400);
      expect(await badSince.json()).toEqual({ error: "invalid since" });

      for (const q of ["limit=0", "limit=501", "limit=abc"]) {
        const badLimit = await jsonRequest(h, "GET", `/api/proxy/spend?${q}`);
        expect(badLimit.status).toBe(400);
      }

      const okSince = await jsonRequest(
        h,
        "GET",
        "/api/proxy/spend?since=2000-01-01T00:00:00.000Z",
      );
      expect(okSince.status).toBe(200);
      const sinceBody = (await okSince.json()) as { since: { requests: number } | null };
      expect(sinceBody.since?.requests).toBe(2);
    } finally {
      h.close();
    }
  });

  it("normalizes offset since timestamps before querying", async () => {
    const h = controlHarness({ now: () => new Date("2026-12-20T12:30:00.000Z") });
    try {
      await postChat(h, chatPayload());
      const res = await jsonRequest(h, "GET", "/api/proxy/spend?since=2026-12-20T14:00:00%2B02:00");
      const body = (await res.json()) as { since: { requests: number } | null };
      expect(body.since?.requests).toBe(1);
    } finally {
      h.close();
    }
  });

  it("computes pace status with an injected clock", async () => {
    const now = () => new Date("2026-12-20T12:00:00.000Z"); // 50% through the UTC day
    const onTrack = controlHarness({ projectCaps: true, now });
    try {
      seedPaid(onTrack, 0.5);
      const res = await jsonRequest(onTrack, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as {
        pace: {
          daily: {
            status: string;
            capUsd: number;
            ratio: number;
            elapsedFraction: number;
            projectedUsd: number;
          };
        };
      };
      expect(body.pace.daily.status).toBe("on_track");
      expect(body.pace.daily.capUsd).toBe(2);
      expect(body.pace.daily.ratio).toBeCloseTo(0.25, 6);
      expect(body.pace.daily.elapsedFraction).toBeCloseTo(0.5, 6);
      expect(body.pace.daily.projectedUsd).toBeCloseTo(1, 6);
    } finally {
      onTrack.close();
    }

    const ahead = controlHarness({ projectCaps: true, now });
    try {
      seedPaid(ahead, 1.5);
      const res = await jsonRequest(ahead, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as {
        pace: { daily: { status: string; projectedUsd: number } };
      };
      expect(body.pace.daily.status).toBe("ahead");
      expect(body.pace.daily.projectedUsd).toBeCloseTo(3, 6);
    } finally {
      ahead.close();
    }

    const exceeded = controlHarness({ projectCaps: true, now });
    try {
      seedPaid(exceeded, 2);
      const res = await jsonRequest(exceeded, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as { pace: { daily: { status: string } } };
      expect(body.pace.daily.status).toBe("exceeded");
    } finally {
      exceeded.close();
    }

    const noCap = controlHarness({ now });
    try {
      const res = await jsonRequest(noCap, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as {
        pace: { daily: { status: string; capUsd: null; ratio: null } };
      };
      expect(body.pace.daily.status).toBe("no_cap");
      expect(body.pace.daily.capUsd).toBeNull();
      expect(body.pace.daily.ratio).toBeNull();
    } finally {
      noCap.close();
    }

    const zeroCap = controlHarness({ projectCaps: true, zeroProjectCaps: true, now });
    try {
      const res = await jsonRequest(zeroCap, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as { pace: { daily: { ratio: number } } };
      expect(body.pace.daily.ratio).toBe(1);
    } finally {
      zeroCap.close();
    }
  });

  it("adds an exhaustion decision to the daily and monthly pace", async () => {
    type Exhaustion = {
      burnUsdPerHour: number;
      secondsUntilReset: number;
      projectedExhaustionSeconds: number | null;
      willLastUntilReset: boolean;
      label: string;
    };
    const now = () => new Date("2026-12-20T12:00:00.000Z"); // 12h until UTC day end

    const noCap = controlHarness({ now });
    try {
      const res = await jsonRequest(noCap, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as { pace: { daily: { exhaustion: Exhaustion } } };
      expect(body.pace.daily.exhaustion.label).toBe("No cap");
      expect(body.pace.daily.exhaustion.willLastUntilReset).toBe(true);
      expect(body.pace.daily.exhaustion.projectedExhaustionSeconds).toBeNull();
    } finally {
      noCap.close();
    }

    const zeroBurn = controlHarness({ projectCaps: true, now });
    try {
      const res = await jsonRequest(zeroBurn, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as { pace: { daily: { exhaustion: Exhaustion } } };
      expect(body.pace.daily.exhaustion.label).toBe("Lasts until reset");
      expect(body.pace.daily.exhaustion.projectedExhaustionSeconds).toBeNull();
    } finally {
      zeroBurn.close();
    }

    const lasts = controlHarness({ projectCaps: true, now });
    try {
      seedPaid(lasts, 0.5);
      const res = await jsonRequest(lasts, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as { pace: { daily: { exhaustion: Exhaustion } } };
      expect(body.pace.daily.exhaustion.willLastUntilReset).toBe(true);
      expect(body.pace.daily.exhaustion.label).toBe("Lasts until reset");
      expect(body.pace.daily.exhaustion.secondsUntilReset).toBe(43200);
    } finally {
      lasts.close();
    }

    const runsOut = controlHarness({ projectCaps: true, now });
    try {
      seedPaid(runsOut, 1.5);
      const res = await jsonRequest(runsOut, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as { pace: { daily: { exhaustion: Exhaustion } } };
      expect(body.pace.daily.exhaustion.willLastUntilReset).toBe(false);
      expect(body.pace.daily.exhaustion.label).toBe("Runs out in 4h");
    } finally {
      runsOut.close();
    }

    const reached = controlHarness({ projectCaps: true, now });
    try {
      seedPaid(reached, 2);
      const res = await jsonRequest(reached, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as { pace: { daily: { exhaustion: Exhaustion } } };
      expect(body.pace.daily.exhaustion.label).toBe("Cap reached");
      expect(body.pace.daily.exhaustion.projectedExhaustionSeconds).toBe(0);
      expect(body.pace.daily.exhaustion.willLastUntilReset).toBe(false);
    } finally {
      reached.close();
    }
  });

  it("reports the reserve and token breakdown additively", async () => {
    const h = controlHarness({ projectCaps: true });
    try {
      const res = await jsonRequest(h, "GET", "/api/proxy/spend");
      const body = (await res.json()) as {
        reserve: { reservePct: number; appliesTo: string; backgroundProjects: string[] };
        tokens: {
          today: {
            tokensIn: number;
            tokensOut: number;
            tokensCacheRead: number;
            tokensCacheWrite: number;
          };
        };
        pricing: { useBundledTable: boolean; bundledUpdatedAt: string };
      };
      expect(body.reserve.reservePct).toBe(0);
      expect(body.reserve.appliesTo).toBe("background");
      expect(Array.isArray(body.reserve.backgroundProjects)).toBe(true);
      expect(body.tokens.today.tokensCacheRead).toBe(0);
      expect(body.pricing.useBundledTable).toBe(true);
      expect(typeof body.pricing.bundledUpdatedAt).toBe("string");
    } finally {
      h.close();
    }
  });

  it("uses the reserve-adjusted project cap for exhaustion", async () => {
    const now = () => new Date("2026-12-20T12:00:00.000Z");
    const h = controlHarness({ projectCaps: true, backgroundProject: true, now });
    try {
      seedPaid(h, 1.8);
      const res = await jsonRequest(h, "GET", "/api/proxy/spend?project=agentbar");
      const body = (await res.json()) as {
        pace: {
          daily: {
            capUsd: number;
            exhaustion: { label: string; projectedExhaustionSeconds: number };
          };
        };
      };
      expect(body.pace.daily.capUsd).toBe(2);
      expect(body.pace.daily.exhaustion.label).toBe("Cap reached");
      expect(body.pace.daily.exhaustion.projectedExhaustionSeconds).toBe(0);
    } finally {
      h.close();
    }
  });
});
