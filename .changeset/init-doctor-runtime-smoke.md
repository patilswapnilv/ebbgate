---
"ebbgate": patch
---

`ebbgate init` and `ebbgate doctor` detect installed-but-stopped local runtimes (Ollama, LM Studio, LiteLLM) via PATH/app probes, and run optional privacy-safe 1-token smoke completions (`--skip-smoke` / `EBBGATE_SKIP_SMOKE` to opt out). `doctor --fix` still never starts services.
