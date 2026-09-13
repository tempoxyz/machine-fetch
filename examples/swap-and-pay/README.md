# Swap and pay on Tempo

```bash
pnpm example:swap-and-pay
```

Requires Foundry v1.8.1+ and `pnpm install --frozen-lockfile`; see [local setup](../README.md).
No keys, faucet, or public network are needed.

[client.ts](./client.ts) pays a local API charging **0.01 PAY** using local OUSD. Setup seeds the
real Tempo DEX's OUSD/pathUSD and PAY/pathUSD order books. Mppx batches approval, swap, and payment
atomically. A small pathUSD balance pays gas; the payer starts with zero PAY.

`tempoDex({ chainId, inputs, outputs })` explicitly targets the local chain and deployed tokens.
The library's default chain remains mainnet. The $0.25 `maxPayment` limits the API price.

The example requires a successful receipt containing both the OUSD debit and PAY delivery in
**the same transaction**, then verifies both wallet balances:

```text
{ data: 'Paid with a Tempo stablecoin' }
Verified on local Tempo: OUSD spent, PAY received.
```

See the [paid server](../shared/tempo-server.ts) and [receipt assertions](../localnet/verify.ts).
