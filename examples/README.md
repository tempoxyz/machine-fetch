# Local swap examples

All four examples run end to end on disposable local chains. They deploy contracts, mint test
tokens, seed liquidity, make paid HTTP requests, sign transactions, and assert on-chain balances.
No wallet setup, faucet, public RPC, fork, mainnet funds, or mocked signing is needed.

Install [Foundry v1.8.1](https://github.com/foundry-rs/foundry/releases/tag/v1.8.1) or newer with
Tempo support and the repository's Node/pnpm dependencies:

```bash
foundryup --install v1.8.1
pnpm install --frozen-lockfile
pnpm test:e2e
```

Set `ANVIL_BIN=/absolute/path/to/anvil` to use an isolated Foundry installation. An older Anvil
without `--network tempo` cannot run this suite. Runtime Solidity compilation uses the pinned
`solc` package; no separate Solidity compiler installation is needed.

The Uniswap packages supply precompiled artifacts only. A scoped pnpm override excludes their
unused Hardhat watcher; another pins the compiler's temporary-file dependency to a patched version.

| Level | Example | Run individually |
| --- | --- | --- |
| Basic | [Swap and pay on Tempo](./swap-and-pay/) | `pnpm example:swap-and-pay` |
| Basic | [Swap with spending limits](./swap-with-limits/) | `pnpm example:swap-with-limits` |
| Intermediate | [Swap to pay an x402 API](./swap-x402/) | `pnpm example:swap-x402` |
| Intermediate | [Cross-chain swap and pay](./cross-chain-swap/) | `pnpm example:cross-chain-swap` |

Each command provisions fresh chains, runs assertions, and closes its HTTP servers and Anvil
processes. `pnpm test:e2e` shares one setup across all four scenarios. A failure exits nonzero.
CI runs the same suite with Foundry pinned to v1.8.1.

## What runs locally

- **Tempo, chain 31337:** Anvil's real TIP-20 and stablecoin DEX precompiles. Setup creates OUSD
  and PAY test tokens and seeds OUSD/pathUSD and PAY/pathUSD books. The payer starts with OUSD,
  no PAY, and pathUSD solely for transaction fees. The API requests PAY so fee funding cannot
  accidentally bypass the demonstrated swap.
- **EVM, chain 31338:** Real Uniswap V3 factory, pool, quoter, and SwapRouter02 deployments from
  pinned upstream artifacts. The source token and USDC-compatible payment token are local
  fixtures. The payment token verifies EIP-3009 signatures, validity windows, and used nonces.
- **Paid servers:** Real loopback HTTP, Mppx challenges, the official x402 client, and on-chain
  settlement. Balance checks and transaction receipts prove delivery.
- **Cross-chain relay:** A local inventory service exchanges OUSD for USDC at a fixed test rate.
  It confirms real transfers on both chains. This emulates the relay integration boundary; it
  does not test Relay Protocol's hosted service, production liquidity, or solver behavior.

The bootstrap uses Anvil's public development mnemonic only for local deployment. Payer and
recipient keys are generated in memory and never printed or saved. Ports are dynamically
allocated and bound to loopback. No existing node is reused, and mainnet RPC/key environment
variables are not used by the local setup.

Read [localnet/setup.ts](./localnet/setup.ts) for deployment and liquidity setup,
[localnet/e2e.ts](./localnet/e2e.ts) for the suite, and
[localnet/contracts/Fixtures.sol](./localnet/contracts/Fixtures.sol) for the test contracts.
The mintable fixtures and inventory relay are deliberately local-only, not production contracts.

Existing integration snippets and the separate
[testnet inventory-relay demo](./tempo-testnet-mpp-x402/) remain available.
