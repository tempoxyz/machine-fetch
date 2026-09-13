# Cross-chain swap and pay

```bash
pnpm example:cross-chain-swap
```

Requires Foundry v1.8.1+ and installed repository dependencies; see [local setup](../README.md).
Both chains and the paid HTTP server run locally. No external relay or funds are required.

[client.ts](./client.ts) prepares an x402 payment on local EVM chain 31338 using OUSD on local
Tempo chain 31337. The payer starts with zero destination USDC.

The [inventory relay](./relay.ts) quotes a fixed **1 OUSD : 1 USDC** test rate. It checks available
inventory, transfers the payer's OUSD to the relay on Tempo, waits for a successful receipt,
then releases USDC from its EVM inventory. `relayFund` independently checks destination balance
before the official x402 client creates its authorization. The local server settles that
authorization on-chain.

```text
Local relay: source deposit and destination release confirmed.
{ data: 'Paid with USDC via x402' }
Verified on both chains: OUSD deposited, USDC relayed, x402 payment settled.
```

Assertions verify source spending, relay inventory reduction, exact recipient USDC delivery,
and zero leftover payer USDC. Both transfers and the final payment execute on real local nodes.

This emulates the cross-chain integration boundary with a custodial inventory service. It does
not test Relay Protocol's hosted API, production bridge economics, or solver finality. The
service is local-only and has no durable recovery; production ambiguous deposits require
reconciliation. Every run discards the entire environment rather than reusing ambiguous state.
