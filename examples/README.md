# Swap examples

Requires Node, pnpm, and Docker Compose.

```bash
pnpm install
pnpm test:e2e
```

| Example | Run |
| --- | --- |
| [Tempo swap + payment](./swap-and-pay/client.ts) | `pnpm example:swap-and-pay` |
| [Spending limits](./swap-with-limits/client.ts) | `pnpm example:swap-with-limits` |
| [Uniswap + x402](./swap-x402/client.ts) | `pnpm example:swap-x402` |
| [Cross-chain + x402](./cross-chain-swap/client.ts) | `pnpm example:cross-chain-swap` |

Each command starts fresh containers, seeds liquidity, verifies real payments, and cleans up.
[Shared test fixtures](../test/e2e/) handle setup and assertions. USDC and USDT are local test
contracts; the cross-chain example uses a local inventory relay.
