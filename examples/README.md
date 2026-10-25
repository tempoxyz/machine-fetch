# Examples

Requires Node, pnpm, and Docker Compose.

```bash
pnpm install
pnpm test:e2e
```

| Example | Run |
| --- | --- |
| [Tempo swap + payment](./swap-and-pay/client.ts) | `pnpm example:swap-and-pay` |
| [Spending limits](./swap-with-limits/) | `pnpm example:swap-with-limits` |
| [Access key spending limits](./swap-with-key-limit/) | `pnpm example:swap-with-key-limit` |
| [Uniswap + x402](./swap-x402/client.ts) | `pnpm example:swap-x402` |
| [Cross-chain + x402](./cross-chain-swap/client.ts) | `pnpm example:cross-chain-swap` |
| [Stargate + x402](./stargate-bridge/client.ts) | `pnpm example:stargate-bridge` |

Each command starts fresh containers, seeds liquidity, verifies real payments, and cleans up.
Docker Compose runs Anvil Tempo (31337) and EVM (31338) nodes without forks. [Shared test
fixtures](../test/e2e/) seed a pathUSD/USDC Tempo order book and a USDT/USDC Uniswap V3 pool,
generate payers and recipients in memory, and assert balances. USDC and USDT are local test
contracts. The cross-chain example uses a local inventory relay with a fixed 1:1 rate; it emulates
the relay boundary, not a production provider.

## Integration snippets

These typecheck in CI but need your own keys, endpoints, or providers:

| File | Shows |
| --- | --- |
| [tempo-autoswap.ts](./tempo-autoswap.ts) | Tempo MPP payment funded from OUSD through `autoSwap` |
| [mppx-x402.ts](./mppx-x402.ts) | One mppx client paying MPP or x402 challenges |
| [existing-x402.ts](./existing-x402.ts) | Adding a payment limit to an existing x402 client |
| [client-transport.ts](./client-transport.ts) | A custom Fetch transport under `X402Fetch.client` |
| [evm-fund.ts](./evm-fund.ts) | Same-chain EVM funding through trusted routes |
| [custom-funder.ts](./custom-funder.ts) | A minimal custom `Funder.Funder` |
| [tempo-base-relay.ts](./tempo-base-relay.ts) | Tempo OUSD to Base USDC funding from two Viem clients |
| [relay-protocol.ts](./relay-protocol.ts) | Relay Protocol route with a custom signer |
| [cross-chain-x402.ts](./cross-chain-x402.ts), [cross-chain-mppx.ts](./cross-chain-mppx.ts), [mppx-cross-chain.config.ts](./mppx-cross-chain.config.ts) | Wiring cross-chain funding into each client |
| [tempo-testnet-mpp-x402](./tempo-testnet-mpp-x402/) | A live Tempo testnet walkthrough |
