# Tempo testnet MPP + x402

Runs a combined payment server inspired by mppx's `x402-mpp` example. Its `/api/paid` endpoint
offers either:

- 0.001 pathUSD through MPP on Tempo testnet (chain 42431), or
- 0.001 USDC through x402 on Base Sepolia.

The mppx client is configured with only the `evm` method, so it selects the x402 offer. A trusted,
prefunded inventory relay accepts 0.001 pathUSD from the client on Tempo testnet and releases 0.001
canonical USDC to the same client address on Base Sepolia. The client then signs the x402 payment,
and the E2E check verifies that the server recipient received the USDC.

A new client key is generated and funded from the public Tempo testnet faucet by default. The relay
is intentionally application-owned because Relay Protocol and other public bridge providers do not
currently route Tempo testnet (42431) to Base Sepolia (84532).

Run the complete flow:

```bash
RELAY_PRIVATE_KEY=0x... pnpm testnet
```

Or run the processes separately:

```bash
pnpm testnet:server
pnpm testnet:client
```

The relay account needs canonical Base Sepolia USDC. Its EIP-3009 inventory release is submitted by
the configured x402 facilitator, so it does not need Base Sepolia ETH. Set `RELAY_PRIVATE_KEY` to
that test-only account. Use a fresh, undelegated EOA: smart accounts and EIP-7702 delegated
addresses require their own ERC-1271-compatible signing adapter. `PURL_PRIVATE_KEY`, the key used by
the `purl` CLI, is deliberately not read as a fallback.
Set `TEMPO_PRIVATE_KEY` to reuse a client testnet account, `TEMPO_RPC_URL` or
`BASE_SEPOLIA_RPC_URL` to override RPCs, `BASE_URL` for a separately hosted server, or
`X402_FACILITATOR_URL` to change the x402 test facilitator. Never use a production key.

Base Sepolia is intentional: a testnet example must not imply that testnet pathUSD can fund valuable
Base mainnet USDC. The inventory relay is custodial and test-only: it validates USDC inventory
before accepting pathUSD, but a crash after the Tempo transfer requires manual reconciliation.
