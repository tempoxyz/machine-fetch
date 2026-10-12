# Swap with spending limits

The [swap-and-pay client](../swap-and-pay/client.ts) pays with a $0.25 limit and 0.5% slippage.
This scenario sends it a $1 challenge, which is rejected with `PaymentPolicyError` before any swap
or signature, and verifies that balances are unchanged.

```bash
pnpm example:swap-with-limits
```

See [setup](../README.md).
