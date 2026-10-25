---
"machine-fetch": patch
---

`FileStore` records the completion of an operation without a reference in its completion file instead of its reference file, which held a value machine-fetch 0.4 cannot read: one such completion made every `list()` on 0.4 workers sharing the directory throw, and `get` fail for that ID. A release now settles against completion in the completion file too, so the two still exclude each other, and a read finishes a release that 0.4 or an interrupted worker left. A reference that races the completion of an operation without one may now attach to it.
