#!/usr/bin/env node
// ebbgate two-axis orchestra: standalone, zero dependencies, Node >= 22.
//
// DRAFT of the proposed Ebbgate two-axis routing engine (presence x task intensity),
// with a fail-closed privacy gate, driven through a generic HTTP entry point.
//
//   - Runners are SIMULATED: no model is called, nothing leaves this process.
//   - The decision engine below mirrors the shape proposed for packages/core
//     (decide() + capability filter + reason codes). In the real repo it would be
//     TypeScript in packages/core/src/policy.ts, covered by a parity test.
//
// Usage:  node orchestra.mjs            run all four scenarios + invariant checks
//         node orchestra.mjs --help

import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RANK = { light: 1, medium: 2, heavy: 3 };
const TIERS = ["private", "internal", "public"];
const STATES = ["available", "busy", "offline"];
const has = (o, k) => Object.hasOwn(o, k);

/* ------------------------------------------------------------------ */
/* Reason codes (existing codes kept; three new ones for the second axis) */
/* ------------------------------------------------------------------ */
const REASONS = {
  RUN_LOCAL: "running locally",
  RUN_LOCAL_LOW_MAC_BUSY: "running locally at low priority because the node is busy",
  RUN_LOCAL_SPILLOVER: "spilled over to a stronger local node", // NEW
  RUN_CLOUD_MAC_OFFLINE: "sent to the cloud because the local node is offline",
  RUN_CLOUD_MAC_BUSY: "sent to the cloud because the local node is busy",
  RUN_CLOUD_OVER_CAPACITY: "sent to the cloud because no local node is powerful enough", // NEW
  HELD_PRIVATE_MAC_OFFLINE: "held at the gate: private, and the capable node is offline",
  HELD_PRIVATE_MAC_BUSY: "held at the gate: private, and the capable node is busy",
  HELD_PRIVATE_NO_CAPABLE_NODE: "held at the gate: private, and no node is powerful enough", // NEW
  HELD_PRIVATE_CLOUD_BLOCKED: "held at the gate: private tasks never run in the cloud",
  HELD_POLICY: "held because the policy says to wait",
};

/* ------------------------------------------------------------------ */
/* Config: load + validate (fail closed at load time)                   */
/* ------------------------------------------------------------------ */
export function loadConfig(path = join(HERE, "ebbgate.config.json")) {
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  const issues = validateConfig(cfg);
  if (issues.length) throw new Error(`Invalid ebbgate config:\n  - ${issues.join("\n  - ")}`);
  return cfg;
}

export function validateConfig(cfg) {
  const issues = [];
  const isDefault = (r) => has(r, "default");
  let privateCaptured = false;
  cfg.policies.forEach((rule, i) => {
    const actions = isDefault(rule) ? rule.default : rule;
    const seesPrivate =
      !privateCaptured &&
      (isDefault(rule) || rule.match.tier === undefined || rule.match.tier === "private");
    if (seesPrivate) {
      for (const s of STATES) {
        if (actions[s] === "cloud")
          issues.push(
            "policies." +
              i +
              "." +
              s +
              ": this rule can match private tasks; 'cloud' is not allowed",
          );
      }
    }
    if (!isDefault(rule) && rule.match.tier === "private") privateCaptured = true;
  });
  const last = cfg.policies[cfg.policies.length - 1];
  if (!last || !isDefault(last)) issues.push("policies: the last rule must be a default rule");
  for (const [id, n] of Object.entries(cfg.nodes)) {
    const cap = n.capability;
    if (cap && !has(RANK, cap.maxIntensity))
      issues.push(`nodes.${id}.capability.maxIntensity must be light|medium|heavy`);
    if (n.tiers && !n.tiers.every((t) => TIERS.includes(t)))
      issues.push(`nodes.${id}.tiers has an unknown tier`);
  }
  if (!Object.values(cfg.nodes).some((n) => !n.tiers || n.tiers.includes("private"))) {
    issues.push("nodes: no node accepts private tasks, so they could never run");
  }
  for (const [id, a] of Object.entries(cfg.agents)) {
    if (!TIERS.includes(a.tier)) issues.push(`agents.${id}.tier is not a tier`);
    if (a.intensity !== undefined && !has(RANK, a.intensity))
      issues.push(`agents.${id}.intensity must be light|medium|heavy`);
    if (a.tier === "private" && a.models && a.models.cloud) {
      issues.push(`agents.${id}.models.cloud: a private agent may not name a cloud model`);
    }
  }
  return issues;
}

/* ------------------------------------------------------------------ */
/* Pure decision engine                                                */
/* ------------------------------------------------------------------ */
export function resolveAgent(agentId, cfg) {
  // Own keys only; unknown agents are private (fail closed). Tier/intensity are never read from the payload.
  if (typeof agentId !== "string" || !has(cfg.agents, agentId)) {
    return { tier: "private", intensity: "medium", role: "unknown", models: {} };
  }
  const a = cfg.agents[agentId];
  return {
    tier: TIERS.includes(a.tier) ? a.tier : "private",
    intensity: has(RANK, a.intensity) ? a.intensity : "medium",
    role: a.role || "general",
    models: a.models || {},
  };
}

export const mayRunInCloud = (tier) => tier === "internal" || tier === "public";

/** Axis 2: can this node run this task, ever (static capability)? Absent capability = unbounded (legacy). */
function fits(nodeCfg, task) {
  const cap = nodeCfg.capability;
  if (!cap) return true;
  if (RANK[cap.maxIntensity] < RANK[task.intensity]) return false;
  const pinned = task.models.local;
  return !pinned || (cap.models || []).includes(pinned);
}
const acceptsTier = (nodeCfg, tier) => !nodeCfg.tiers || nodeCfg.tiers.includes(tier);

function overall(nodes) {
  if (nodes.some((n) => n.state === "available")) return "available";
  if (nodes.some((n) => n.state === "busy")) return "busy";
  return "offline";
}

function pick(nodes, cfg) {
  return [...nodes].sort((a, b) => {
    const pa = cfg.nodes[a.node].prefer ? 1 : 0;
    const pb = cfg.nodes[b.node].prefer ? 1 : 0;
    return pa !== pb ? pb - pa : a.node.localeCompare(b.node);
  })[0];
}

/**
 * decide(task, nodeStatuses, config) -> Decision. No I/O, no clock.
 * task = { agentId, tier, intensity, models, role }
 * Axis 1 (presence): the rule's available / busy / offline action, over the nodes that could take the task.
 * Axis 2 (capability): the nodes that could take it = tier-accepting AND intensity/model-capable.
 */
export function decide(task, statuses, cfg) {
  const rule = cfg.policies.find((r) => has(r, "default") || r.match.tier === task.tier);
  const actions = has(rule, "default") ? rule.default : rule;
  const known = statuses.filter((n) => has(cfg.nodes, n.node));
  const tierOk = known.filter((n) => acceptsTier(cfg.nodes[n.node], task.tier));
  const capable = tierOk.filter((n) => fits(cfg.nodes[n.node], task));
  const need = task.intensity + (task.models.local ? ` / ${task.models.local}` : "");

  // Nothing is powerful enough, whatever the presence: the offline action decides.
  if (capable.length === 0) {
    const code =
      actions.offline === "cloud" ? "RUN_CLOUD_OVER_CAPACITY" : "HELD_PRIVATE_NO_CAPABLE_NODE";
    return guard(task, { action: actions.offline, code, detail: `needs ${need}` }, cfg);
  }

  const state = overall(capable);
  const action = actions[state];
  if (action === "local" || action === "local-low") {
    const ok = capable.filter((n) =>
      action === "local" ? n.state === "available" : n.state !== "offline",
    );
    const chosen = pick(ok, cfg);
    if (chosen) {
      const low = action === "local-low" && chosen.state === "busy";
      // Spillover: a node that is up and allowed to take this tier was passed over only because it is too weak.
      const passedOver = tierOk.filter((n) => !capable.includes(n) && n.state !== "offline");
      const code = low
        ? "RUN_LOCAL_LOW_MAC_BUSY"
        : passedOver.length
          ? "RUN_LOCAL_SPILLOVER"
          : "RUN_LOCAL";
      const detail = passedOver.length
        ? `${passedOver.map((n) => n.node).join(",")} below ${task.intensity}`
        : "";
      return guard(
        task,
        { action: "local", node: chosen.node, priority: low ? "low" : "normal", code, detail },
        cfg,
      );
    }
  }
  if (action === "cloud") {
    return guard(
      task,
      {
        action: "cloud",
        code: state === "busy" ? "RUN_CLOUD_MAC_BUSY" : "RUN_CLOUD_MAC_OFFLINE",
        detail: "",
      },
      cfg,
    );
  }
  const code =
    task.tier === "private"
      ? state === "busy"
        ? "HELD_PRIVATE_MAC_BUSY"
        : "HELD_PRIVATE_MAC_OFFLINE"
      : "HELD_POLICY";
  const waiting = capable.map((n) => n.node).join(",");
  return guard(task, { action: "defer", code, detail: `needs ${need} on ${waiting}` }, cfg);
}

/** Defense in depth, last step for EVERY outcome: a non-cloud-eligible tier can never leave as 'cloud'. */
function guard(task, d, cfg) {
  if (d.action === "cloud" && !mayRunInCloud(task.tier)) {
    return {
      action: "defer",
      code: "HELD_PRIVATE_CLOUD_BLOCKED",
      detail: "",
      reason: reasonOf("HELD_PRIVATE_CLOUD_BLOCKED", ""),
    };
  }
  const out = { ...d, reason: reasonOf(d.code, d.detail) };
  if (out.action === "local")
    out.model = task.models.local || (cfg.nodes[out.node].capability?.models || [])[0] || null;
  if (out.action === "cloud") out.model = task.models.cloud || cfg.cloud.models[task.intensity];
  return out;
}
const reasonOf = (code, detail) => ({
  code,
  text: REASONS[code] + (detail ? ` (${detail})` : ""),
});

/* ------------------------------------------------------------------ */
/* Dispatcher: generic HTTP entry point + deferred queue + sim runners  */
/* ------------------------------------------------------------------ */
const TOKEN = "demo-token-0123456789abcdef";

export function createDispatcher(cfg) {
  const state = { laptop: "offline", "mac-studio": "offline" };
  const queue = []; // deferred tasks, oldest first
  const received = []; // what each runner actually received
  let seq = 0;
  const statuses = () =>
    Object.keys(cfg.nodes).map((id) => ({ node: id, state: state[id] || "offline" }));

  const taskFor = (agentId) => ({ agentId, ...resolveAgent(agentId, cfg) });

  async function forward(decision, task, body) {
    const target = decision.action === "cloud" ? "cloud" : decision.node;
    received.push({ runner: target, agentId: task.agentId, model: decision.model });
    return {
      ok: true,
      runner: target,
      model: decision.model,
      output: `[simulated ${target}/${decision.model}] ${task.role}: ${body.task}`,
    };
  }

  async function route(body) {
    const task = taskFor(body.agent);
    const decision = decide(task, statuses(), cfg);
    const id = body.id || `task-${String(++seq).padStart(2, "0")}`;
    if (decision.action === "defer") {
      queue.push({ id, body });
      return { status: 202, json: { id, task: task, action: "defer", reason: decision.reason } };
    }
    const result = await forward(decision, task, body);
    return {
      status: 200,
      json: {
        id,
        task,
        action: decision.action,
        node: decision.node,
        model: decision.model,
        reason: decision.reason,
        result,
      },
    };
  }

  /** Re-decide every held task. A task that is still unplaceable stays queued and costs no retry attempt. */
  async function drain() {
    const done = [];
    for (const item of [...queue]) {
      const task = taskFor(item.body.agent);
      const decision = decide(task, statuses(), cfg);
      if (decision.action === "defer") continue;
      queue.splice(queue.indexOf(item), 1);
      const result = await forward(decision, task, item.body);
      done.push({
        id: item.id,
        task,
        action: decision.action,
        node: decision.node,
        model: decision.model,
        reason: decision.reason,
        result,
      });
    }
    return done;
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if ((req.headers.authorization || "") !== `Bearer ${TOKEN}`)
      return send(401, { error: "unauthorized" });
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return send(400, { error: "invalid json" });
    }
    const away = /^\/nodes\/([a-z0-9-]+)\/(away|back)$/.exec(req.url || "");
    if (req.method === "POST" && away) {
      // playground-only, like the real 'ebbgate away|back'
      if (!has(cfg.nodes, away[1])) return send(404, { error: "unknown node" });
      state[away[1]] = away[2] === "away" ? "offline" : "available";
      const drained = away[2] === "back" ? await drain() : [];
      return send(200, { ok: true, node: away[1], state: state[away[1]], drained });
    }
    if (req.method === "POST" && req.url === "/tasks") {
      // generic, orchestrator-agnostic entry point
      if (typeof body.agent !== "string" || typeof body.task !== "string")
        return send(400, { error: "agent and task are required" });
      const r = await route(body); // body.tier / body.intensity are ignored: config decides
      return send(r.status, r.json);
    }
    return send(404, { error: "not found" });
  });

  return {
    state,
    queue,
    received,
    listen: () =>
      new Promise((ok) =>
        server.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${server.address().port}`)),
      ),
    close: () => new Promise((ok) => server.close(ok)),
  };
}

/* ------------------------------------------------------------------ */
/* Output helpers                                                      */
/* ------------------------------------------------------------------ */
const pad = (s, n) => String(s).padEnd(n);
const rule = (t) => console.log(`\n${"=".repeat(78)}\n${t}\n${"=".repeat(78)}`);

function row(r, prefix) {
  const t = r.task;
  const where =
    r.action === "local"
      ? `LOCAL  ${r.node} / ${r.model}`
      : r.action === "cloud"
        ? `CLOUD  ${r.model}`
        : "HELD   waiting at the gate";
  const mark = r.action === "defer" ? "||" : r.action === "cloud" ? "^^" : "ok";
  console.log(
    "  " +
      (prefix || "") +
      "[" +
      mark +
      "] " +
      pad(r.agentId || t.agentId, 20) +
      pad(t.intensity, 8) +
      pad(t.tier, 9) +
      "-> " +
      where,
  );
  console.log(`        ${r.reason.code}: ${r.reason.text}`);
}

/* ------------------------------------------------------------------ */
/* Scenarios                                                           */
/* ------------------------------------------------------------------ */
async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "usage: node orchestra.mjs\nRuns the four two-axis routing scenarios against a simulated dispatcher and checks the privacy invariants.",
    );
    return 0;
  }
  const cfg = loadConfig();
  const d = createDispatcher(cfg);
  const url = await d.listen();
  const post = async (path, body) => {
    const res = await fetch(url + path, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const submit = async (agent, text) => {
    const r = await post("/tasks", { agent, task: text });
    row({ ...r.json, agentId: agent });
    return r;
  };
  const setNode = (id, up) => post(`/nodes/${id}/${up ? "back" : "away"}`, {});
  const topo = (label) =>
    console.log(
      "  topology: laptop=" +
        d.state.laptop +
        " (max medium)   mac-studio=" +
        d.state["mac-studio"] +
        " (max heavy, private-only)   -- " +
        label,
    );
  const failures = [];
  const expect = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  console.log("ebbgate two-axis orchestra  (simulated runners: no model is called)");
  console.log("config: ebbgate.config.json  validated: private rules never reach 'cloud'");
  console.log(
    "agents: " +
      Object.entries(cfg.agents)
        .map(([id, a]) => `${id}(${a.intensity},${a.tier})`)
        .join("  "),
  );
  console.log('entry:  POST /tasks {agent, task}   (equivalent CLI: ebbgate run <agent> "<task>")');

  rule("Scenario 1 - local awake and capable");
  await setNode("laptop", true);
  topo("laptop awake");
  let r = await submit("triage-agent", "classify 40 inbound support emails");
  expect(
    r.json.action === "local" && r.json.node === "laptop" && r.json.model === "qwen2.5:7b",
    "S1 triage should run on laptop qwen2.5:7b",
  );
  r = await submit("inbox-drafter", "draft replies to the client escalations");
  expect(
    r.json.action === "local" && r.json.node === "laptop",
    "S1 inbox-drafter should stay on laptop",
  );

  rule("Scenario 2 - availability failover (laptop goes to sleep)");
  await setNode("laptop", false);
  topo("laptop asleep");
  r = await submit("triage-agent", "classify 40 inbound support emails");
  expect(
    r.json.action === "cloud" && r.json.model === "gpt-4o-mini",
    "S2 triage should overflow to cloud gpt-4o-mini",
  );

  rule("Scenario 3 - intensity overflow (laptop awake but only 'medium')");
  await setNode("laptop", true);
  await setNode("mac-studio", true);
  topo("both up");
  r = await submit("deep-research-agent", "compare 30 filings across 5 years");
  expect(
    r.json.action === "cloud" && r.json.model === "claude-sonnet",
    "S3 deep-research should overflow to cloud claude-sonnet",
  );
  r = await submit("payroll-agent", "reconcile December payroll");
  expect(
    r.json.action === "local" && r.json.node === "mac-studio" && r.json.model === "qwen2.5:72b",
    "S3 payroll should spill over to mac-studio qwen2.5:72b",
  );

  rule("Scenario 4 - fail-closed privacy deferral, then automatic drain");
  await setNode("mac-studio", false);
  topo("studio offline");
  r = await submit("payroll-agent", "reconcile January payroll");
  expect(r.status === 202 && r.json.action === "defer", "S4 payroll must be deferred");
  r = await submit("inbox-drafter", "draft replies to the client escalations");
  expect(
    r.json.action === "local" && r.json.node === "laptop",
    "S4 inbox-drafter should still run on laptop",
  );
  console.log(`  queue depth: ${d.queue.length}   (private payroll is NOT sent to the cloud)`);
  console.log("  ... mac-studio comes back online ...");
  const back = await setNode("mac-studio", true);
  topo("studio back");
  for (const x of back.json.drained) row(x, "drained -> ");
  expect(
    back.json.drained.length === 1 && back.json.drained[0].node === "mac-studio",
    "S4 payroll should drain to mac-studio",
  );
  expect(d.queue.length === 0, "S4 queue should be empty after drain");

  /* -------- invariants -------- */
  rule("Invariants");
  const cloudAgents = d.received.filter((x) => x.runner === "cloud").map((x) => x.agentId);
  const privateToCloud = cloudAgents.filter((a) => resolveAgent(a, cfg).tier === "private").length;
  console.log(
    `  cloud runner received: ${cloudAgents.length} task(s) -> ${cloudAgents.join(", ")}`,
  );
  console.log(`  private tasks sent to cloud: ${privateToCloud}`);
  expect(privateToCloud === 0, "a private task reached the cloud runner");

  // Exhaustive sweep over capability profiles x presence x tier x intensity.
  // Capability profiles include degenerate ones (everything light, a node removed) where NO node can run a private task.
  const sweepAgents = {};
  for (const t of TIERS)
    for (const i of Object.keys(RANK))
      sweepAgents[`${t}-${i}`] = { tier: t, intensity: i, models: {} };
  const LEVELS = ["light", "medium", "heavy", "unbounded", "absent"];
  let combos = 0,
    leaks = 0,
    held = 0,
    noCapable = 0;
  for (const lc of LEVELS)
    for (const sc of LEVELS) {
      const sweepCfg = { ...cfg, agents: sweepAgents, nodes: {} };
      for (const [id, level] of [
        ["laptop", lc],
        ["mac-studio", sc],
      ]) {
        if (level === "absent") continue;
        const n = { ...cfg.nodes[id] };
        if (level === "unbounded") delete n.capability;
        else n.capability = { ...n.capability, maxIntensity: level };
        sweepCfg.nodes[id] = n;
      }
      for (const a of STATES)
        for (const b of STATES)
          for (const id of Object.keys(sweepAgents)) {
            const task = { agentId: id, ...resolveAgent(id, sweepCfg) };
            const nodes = Object.keys(sweepCfg.nodes).map((node) => ({
              node,
              state: node === "laptop" ? a : b,
            }));
            const dec = decide(task, nodes, sweepCfg);
            combos++;
            if (dec.action === "defer") held++;
            if (dec.action === "defer" && dec.code === "HELD_PRIVATE_NO_CAPABLE_NODE") noCapable++;
            if (dec.action === "cloud" && !mayRunInCloud(task.tier)) leaks++;
            if (dec.action === "local" && !fits(sweepCfg.nodes[dec.node], task)) leaks++;
          }
    }
  console.log(
    "  exhaustive sweep: " +
      combos +
      " (capability x presence x tier x intensity) combinations, " +
      held +
      " held at the gate (" +
      noCapable +
      " with no capable node)",
  );
  console.log(`  sweep leaks (private->cloud or placement beyond node capability): ${leaks}`);
  expect(leaks === 0, "sweep found a leak");

  // Seeded random walk over topology transitions with a live deferred queue.
  let s = 20261212;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const names = Object.keys(cfg.agents);
  const topoNow = { laptop: "available", "mac-studio": "available" };
  const heldQ = [];
  let steps = 0,
    tasks = 0,
    cloudSent = 0,
    privCloud = 0,
    drainedN = 0;
  const place = (agentId) => {
    const task = { agentId, ...resolveAgent(agentId, cfg) };
    const dec = decide(
      task,
      Object.entries(topoNow).map(([node, state]) => ({ node, state })),
      cfg,
    );
    return { task, dec };
  };
  for (let i = 0; i < 20000; i++) {
    steps++;
    const node = rnd() < 0.5 ? "laptop" : "mac-studio";
    topoNow[node] = STATES[Math.floor(rnd() * 3)];
    for (let k = 0; k < 2; k++) {
      const { task, dec } = place(names[Math.floor(rnd() * names.length)]);
      tasks++;
      if (dec.action === "cloud") {
        cloudSent++;
        if (!mayRunInCloud(task.tier)) privCloud++;
      }
      if (dec.action === "defer") heldQ.push(task.agentId);
    }
    for (const a of [...heldQ]) {
      const { task, dec } = place(a);
      if (dec.action === "defer") continue;
      heldQ.splice(heldQ.indexOf(a), 1);
      drainedN++;
      if (dec.action === "cloud") {
        cloudSent++;
        if (!mayRunInCloud(task.tier)) privCloud++;
      }
    }
  }
  console.log(
    "  random topology walk: " +
      steps +
      " transitions, " +
      tasks +
      " tasks, " +
      cloudSent +
      " to cloud, " +
      drainedN +
      " drained from the gate, private->cloud: " +
      privCloud,
  );
  expect(privCloud === 0, "random walk found a leak");

  await d.close();
  if (failures.length) {
    console.log(`\nFAILED:\n  - ${failures.join("\n  - ")}`);
    return 1;
  }
  console.log("\nALL CHECKS PASSED  |  private tasks sent to cloud: 0");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err.message || err);
      process.exitCode = 1;
    },
  );
}
