---
layout: home

hero:
  name: Ebbgate
  text: Agents flow to the cloud when your machine sleeps
  tagline: Private work waits at the gate. A presence-aware task dispatcher for Paperclip agents — free local inference when you are on, cloud when you are off, and a tested guarantee that private work never leaves your machines. v0.2.0 adds hardware-aware intensity × capability routing on top.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: Two-axis routing
      link: /two-axis-routing
    - theme: alt
      text: GitHub
      link: https://github.com/patilswapnilv/ebbgate

features:
  - title: Local when you are on
    details: Route work to Ollama (or your local gateway) while the Mac is available. Busy machines get low-priority local runs instead of a silent cloud leak.
  - title: Cloud when you are off
    details: Non-private tasks move to a cloud runtime when the node is offline. Agents keep moving without waiting for you to wake the laptop.
  - title: Private never leaves
    details: Config and runtime guards, plus an adversarial privacy suite. Unknown agents fail closed as private; deferred work waits on disk until a local node returns.
  - title: Capable when it matters (v0.2)
    details: Two-axis routing matches task intensity to node hardware so a light laptop never pretends to host a heavy private job — spillover locally, or hold at the gate. Draft spec and runnable orchestra preview are in-repo.
---

## Quick links

```bash
# zero-setup story (~7 s measured once built) — ships in v0.1.x
npx ebbgate demo

# playground with a real loopback dispatcher
npx ebbgate try

# v0.2.0 preview: two-axis routing with simulated runners (from a clone)
node examples/orchestra/orchestra.mjs
```

`ebbgate@0.2.0` is prepared on `develop` (built-in `node:sqlite`, no native install scripts — plain `npx -y ebbgate@0.2.0 demo` on npm 12; hardware discovery & multi-provider registry, AgentBar control plane, optional two-axis PR A and PR B, init/doctor runtime smoke, localhost OpenAI-compatible proxy with AgentBar controls, cache-token metering and burn-down pace). The CLI `ebbgate run` and remaining [two-axis](./two-axis-routing.md) follow-ups continue after this release; the [orchestra example](../examples/orchestra/) remains a zero-dependency preview. The Paperclip integration is tested with Paperclip 2026.1207.0; spots still to confirm are marked `TODO(verify-paperclip)`. `ebbgate admit` is **experimental** while [paperclip#17402](https://github.com/paperclipai/paperclip/pull/17402) is unmerged.

| Guide | What it covers |
| --- | --- |
| [Getting started](./getting-started.md) | From-zero install through Paperclip and a green `doctor` (`v0.1.x`) |
| [Compose M4 stack](./compose-m4.md) | Pinned Paperclip image + seeded company (`examples/compose`) |
| [Architecture](./architecture.md) | Presence → dispatcher → local / cloud / defer |
| [Privacy guarantee](./privacy-guarantee.md) | The tested promise and threat model |
| [Two-axis routing](./two-axis-routing.md) | `v0.2.0` design: intensity × capability (PR A and PR B shipped), probe, `POST /tasks` |
| [Explainability](./explainability.md) | Reason codes, `status`, `why`, SwiftBar |
| [Troubleshooting](./troubleshooting.md) | Exact error string → cause → fix |
