---
"ebbgate": patch
---

Replace the native `better-sqlite3` dependency with Node's built-in `node:sqlite`, so `npx ebbgate` works on npm 12 without install scripts or ABI rebuilds (#58).
