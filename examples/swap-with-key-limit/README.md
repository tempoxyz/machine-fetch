# Swap through an access key's spending limit

A Tempo DEX swap's `approve` and the DEX's pull of the input each count against an access key's
spending limit. The [client](./client.ts) reads the key's remaining limit and passes half of it to
mppx's `autoSwap` as `maxAmountIn`, so a key that covers the swap's input only once is never asked
to sign a swap that would revert. This scenario pays a $0.01 USDC challenge from pathUSD: under twice the maximum input
the swap is never offered and balances are unchanged; with the limit raised it swaps and pays, and
the key's remaining limit drops by both spends.

```bash
pnpm example:swap-with-key-limit
```

See [setup](../README.md).
