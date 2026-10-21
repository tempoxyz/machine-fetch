---
"machine-fetch": patch
---

Keep reading the destination balance after a cross-chain route reports `completed`, every `pollIntervalMs` until the funding deadline, instead of once. Relay and LayerZero report success before Base's RPC shows the transfer, which surfaced delivered bridges as `FundingRecoveryError`. Rejected reads are retried; a malformed reading still fails at once.
