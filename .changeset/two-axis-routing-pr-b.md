---
"ebbgate": minor
---

Two-axis routing (PR B): the dispatcher now places work by capability. `/run`, `POST /tasks`, deferred replays, interrupted-run recovery and the drain pre-check all resolve intensity/role/models from config (a payload intensity hint may only raise, never lower). Deferred tasks held for capability no longer spend drain attempts toward dead-letter. Runners receive `x-ebbgate-model`, `x-ebbgate-intensity`, `x-ebbgate-role` and `x-ebbgate-decision` headers (body unchanged). The decision audit records `intensity`/`model`, surfaced by `/decisions`, `/status` and `ebbgate why` ("needs heavy").
