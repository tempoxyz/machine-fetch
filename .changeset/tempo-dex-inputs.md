---
'machine-fetch': patch
---

`tempoDex` never offers the requested token as its own swap input. Mppx treats an empty or self-only input list as permission to use its default
swap tokens, which bypassed the configured allowlist.
