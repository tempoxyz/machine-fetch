---
"machine-fetch": minor
---

`CrossChainFunder` takes one or several source accounts, quotes them with `quote` without claiming an operation, saves operation metadata, marks settled operations complete, and raises `CrossChainFunder.OperationMismatchError` when an operation ID is reused for other terms. Relay and Stargate routes accept a `spendLimit` reader for access keys and report a balance-related gas estimation failure as `Funder.SourceBalanceError`; their Tempo detection no longer imports Viem's Tempo chain config.
