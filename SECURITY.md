# Security policy

Ebbgate handles credentials (the Paperclip API key, the dispatcher's shared secret, per-node tokens) and task payloads that can include private work and a run-scoped Paperclip agent token. Its central promise is that `private` tasks never reach a cloud runtime. Please report anything that could break that promise or leak a secret.

## Reporting a vulnerability

**Do not open a public issue.** Report privately through GitHub: open this repository's **Security** tab and choose **Report a vulnerability**. Only the maintainers can see the report.

Please include:

- what you found and how to reproduce it (a failing test is ideal);
- the Ebbgate version or commit, your OS and Node version;
- `ebbgate doctor --json` output if it's relevant (it never prints secret values; still check it before sending).

You can expect an acknowledgement within a few days. Fixes for confirmed issues are released as soon as practical, and reporters are credited unless they prefer not to be.

## Supported versions

Ebbgate is pre-1.0. Only the latest release receives security fixes.

## Scope

In scope: the dispatcher, the presence agent and runner shim, the `ebbgate` CLI, the generated configs, and the privacy guarantee described in [`docs/privacy-guarantee.md`](./docs/privacy-guarantee.md). Vulnerabilities in Paperclip, Ollama, LiteLLM or OpenClaw themselves should go to those projects. How Ebbgate handles secrets and payloads is described in [`docs/security.md`](./docs/security.md).
