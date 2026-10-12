---
'machine-fetch': patch
---

`tempoDex` never offers the requested token as its own swap input. Mppx treats a self-only input
list like an empty one and swaps from its default tokens, which bypassed the configured allowlist.
