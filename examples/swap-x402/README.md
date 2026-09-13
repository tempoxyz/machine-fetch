# Swap to pay an x402 API

```bash
pnpm example:swap-x402
```

Requires Foundry v1.8.1+ and installed repository dependencies; see [local setup](../README.md).
Everything runs locally, including deployed contracts and payment settlement.

[client.ts](./client.ts) wraps an official x402 client with `evmFund`. The payer starts with local
USDbC and zero USDC. A real Uniswap V3 pool supplies **0.10 USDC** using an exact-output swap.
The pool, quoter, and SwapRouter02 are deployed from pinned upstream artifacts, not mocked RPCs.

[uniswap.ts](./uniswap.ts) accepts an explicitly configured deployment. It limits approval and
swap input, simulates before submission, and enforces the deadline on-chain. The x402 client
explicitly allows only the local payment token on the local network, with a per-payment cap.

The [local server](../shared/x402-server.ts) verifies the signature and calls the test token's
`transferWithAuthorization`. The token itself verifies EIP-3009 signatures and nonce reuse.
The server responds only after the transaction succeeds. No facilitator service is needed.

```text
{ data: 'Paid with USDC via x402' }
Verified: Uniswap swap mined; x402 authorization settled; recipient received USDC.
```

Assertions check bounded source spending, zero leftover payer USDC, and exact recipient delivery.
Approval, swap, and settlement are separate transactions. The locally mintable token emulates
USDC's payment interface; it is not Circle's production USDC implementation.
