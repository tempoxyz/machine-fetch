# Swap with spending limits

```bash
pnpm example:swap-with-limits
```

Requires Foundry v1.8.1+ and installed repository dependencies; see [local setup](../README.md).
No real funds are used.

[client.ts](./client.ts) configures a **$0.25 per-payment ceiling** and **50 bps (0.5%) maximum
swap slippage**, then calls the local Tempo server twice:

1. `/api/paid` charges 0.01 PAY. A real OUSD → PAY DEX swap and payment settle atomically.
2. `/api/expensive` charges 1 PAY. `PaymentPolicyError` rejects it before funding or signing.

The script verifies the first transaction's transfer logs and balances. It then asserts that
source and recipient balances remain unchanged after rejection. Unexpected acceptance or a
missing payment fails the run.

```text
{ data: 'Paid with a Tempo stablecoin' }
Verified: $1 challenge rejected; no additional OUSD spent or PAY paid.
```

The rejection is deterministic. Slippage is passed to the real DEX execution; market movement is
not simulated by this example. Neither limit is a gas ceiling or cumulative spending budget.
