---
"ebbgate": patch
---

Handle Paperclip post-202 `issue_disposition_repair` / `scheduled_retry` wakes: classify them, dedupe onto the covering deferral while held, dispatch when a local path is open, and document §4 response semantics. Closes #60.
