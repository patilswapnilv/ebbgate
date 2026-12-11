---
layout: home

hero:
  name: Ebbgate
  text: Agents flow to the cloud when your machine sleeps
  tagline: Private work waits at the gate. A presence-aware task dispatcher for Paperclip agents — free local inference when you are on, cloud when you are off, and a tested guarantee that private work never leaves your machines.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: Read the docs
      link: /architecture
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
  - title: Explain every hold
    details: Stable reason codes such as HELD_PRIVATE_MAC_OFFLINE, an append-only audit log, and ebbgate status / why so you can see exactly why a task is waiting.
---

## Quick links

```bash
# zero-setup story (~7 s measured once built)
npx ebbgate demo

# playground with a real loopback dispatcher
npx ebbgate try
```

`ebbgate@0.1.0` is on npm; **v0.1.1** polish (docs Homepage, richer npm README) is on `develop`. The Paperclip integration is tested with Paperclip 2026.1207.0; spots still to confirm are marked `TODO(verify-paperclip)`. `ebbgate admit` is **experimental** while [paperclip#17402](https://github.com/paperclipai/paperclip/pull/17402) is unmerged.

| Guide | What it covers |
| --- | --- |
| [Getting started](./getting-started.md) | From-zero install through Paperclip and a green `doctor` |
| [Architecture](./architecture.md) | Presence → dispatcher → local / cloud / defer |
| [Privacy guarantee](./privacy-guarantee.md) | The tested promise and threat model |
| [Explainability](./explainability.md) | Reason codes, `status`, `why`, SwiftBar |
| [Troubleshooting](./troubleshooting.md) | Exact error string → cause → fix |
