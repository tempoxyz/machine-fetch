---
"machine-fetch": patch
---

Give cross-chain funding a 300-second default deadline instead of the 30-second policy default, which bridges routinely outlast. A funder may declare `defaultDeadlineSeconds` for payments whose policy leaves `deadlineSeconds` unset; an explicit policy deadline still wins. `CrossChainFunder.create` takes `deadlineSeconds` (default 300), which also bounds `ensureBalance` and `recover` without their own.
