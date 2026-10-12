---
'machine-fetch': minor
---

Add explicit funding plans, durable cross-chain funding, and provider routes.

- Add `plan` and `runPlan` for inspecting a payment before funds move, with bounded independent
  route quotes, immutable payment snapshots, and the selected funder name on lifecycle events.
- Add `crossChainFund` with required durable operation stores, stable attempt IDs, explicit delivery
  guarantees, per-asset `maxFundingSpend` limits, cancellation propagation, `ensureBalance`
  replenishment, and status-only `recover`.
- Add the Relay Protocol route with application-owned signing and recovery, including strict
  deposit-address quotes.
- Add provider-managed Privy routes for same-chain and cross-chain exact-output funding.
- Add memory, browser localStorage, and local filesystem operation stores.
- Add an Mppx CLI extension, a custom Fetch transport for `x402Fetch`, explicit Tempo chain IDs, and
  canonical account presets. Preserve typed x402 preparation errors, including operation IDs.

Breaking changes:

- Shared contracts moved to `machine-fetch/interfaces` and `machine-fetch/interfaces/evm`;
  implementations moved to `adapters/*`, `funders/*`, and `routes/*`. Flat compatibility exports
  and immediate route execution were removed.
- Funder and route options use short, role-based names.
- Requires Node 22+, `mppx` 0.12.0+, and `viem` 2.57.1+.

Documentation is now plain Markdown in the repository; the separate docs site was removed.
