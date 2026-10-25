---
"machine-fetch": minor
---

Operation stores persist caller-supplied `metadata` (a JSON object of at most 4096 bytes), record settlement with `complete(id)`, and delete settled operations with `prune({ completedBefore })`. **Breaking:** `list()` now returns `{ operations, errors }`, reporting unreadable records per item instead of failing, and `claim()` validates operations like stored records. The new `OperationStore` module exports the built-in stores' `serialize` and `deserialize` for custom stores.
