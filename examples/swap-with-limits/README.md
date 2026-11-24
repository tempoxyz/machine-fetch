# Swap with spending limits

The [swap-and-pay client](../swap-and-pay/client.ts) caps each charge at $0.25 with the Tempo
method's `maxAmount` and swaps with 0.5% slippage. This scenario sends it a $1 challenge, which the
method skips before any swap or signature, and verifies that balances are unchanged.

```bash
pnpm example:swap-with-limits
```

See [setup](../README.md).
