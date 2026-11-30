# Swap through an access key's spending limit

A Tempo DEX swap's `approve` and the DEX's pull of the input each count against an access key's
spending limit. The [client](./client.ts) reads the key's remaining limit and offers mppx's
`autoSwap` only when it covers twice the most a swap can spend for one charge (`maxAmount` plus 0.5%
slippage at parity), so a key that covers the swap's input only once is never asked to sign a swap
that would revert. It passes no `maxAmountIn`, which would replace mppx's parity cap on the swap,
and pays at most once per request (`maxPaymentRetries: 1`). This scenario pays a $0.01 USDC
challenge from pathUSD: under that limit the swap is never offered and balances are unchanged; with
the limit raised it swaps and pays, and the key's remaining limit drops by both spends.

```bash
pnpm example:swap-with-key-limit
```

See [setup](../README.md).
