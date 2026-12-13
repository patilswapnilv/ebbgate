---
"ebbgate": patch
---

`ebbgate doctor --fix` applies safe, idempotent repairs (tighten `.env` to mode `600`; create a missing SQLite parent directory). Plain `doctor` stays read-only.
