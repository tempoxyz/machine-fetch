# Tempo testnet MPP + x402

Runs a combined payment server inspired by mppx's `x402-mpp` example. Its `/api/paid` endpoint
offers either:

- 0.001 PATH through MPP on Tempo testnet (chain 42431), or
- 0.001 USDC through x402 on Base Sepolia.

The machine-fetch client supports only the Tempo method, so mppx selects the PATH offer.
machine-fetch then enforces the 0.001 PATH ceiling before mppx signs and submits the payment.
A new client key is generated and funded from the public Tempo testnet faucet by default.

Run the complete flow:

```bash
pnpm example:tempo-testnet
```

Or run the processes separately:

```bash
pnpm example:tempo-testnet:server
pnpm example:tempo-testnet:client
```

Set `TEMPO_PRIVATE_KEY` to reuse a testnet account, `TEMPO_RPC_URL` to override the Tempo testnet
RPC, `BASE_URL` for a separately hosted server, or `X402_FACILITATOR_URL` to change the x402 test
facilitator. Never use a production key.

Base Sepolia is intentional: a testnet example must not imply that testnet PATH can fund valuable
Base mainnet USDC. The x402 route can be tested independently with a Base Sepolia USDC-funded
client.
