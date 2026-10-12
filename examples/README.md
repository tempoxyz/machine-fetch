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
Docker Compose runs Anvil Tempo (31337) and EVM (31338) nodes without forks. [Shared test
fixtures](../test/e2e/) seed a pathUSD/USDC Tempo order book and a USDT/USDC Uniswap V3 pool,
generate payers and recipients in memory, and assert balances. USDC and USDT are local test
contracts. The cross-chain example uses a local inventory relay with a fixed 1:1 rate; it emulates
the relay boundary, not a production provider.
