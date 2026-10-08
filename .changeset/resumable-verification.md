---
"machine-fetch": minor
---

Move shared contracts to `machine-fetch/interfaces` and implementations to `adapters/*`, `funders/*`, and `routes/*`. Remove flat compatibility exports and deprecated runner entry points. Add strict Relay deposit-address quotes.

Separate chain-neutral interfaces from optional Viem types in `interfaces/evm`. Unify cross-chain funding as `crossChainFund` with required durable operations, stable attempt IDs, and explicit status-only `recover`. Remove immediate route execution. Require Node 22+, test isolated packed consumers on Node 22/24, and exclude repository-only examples from published packages.
