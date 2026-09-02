<h1 align="center">machine-fetch</h1>

<p align="center"><b>A programmable Fetch wrapper for machine-paid APIs.</b></p>

<p align="center">
  <a href="#install">Install</a> · <a href="#quick-start">Quick Start</a> · <a href="#existing-clients">Existing Clients</a> · <a href="#funding">Funding</a> · <a href="./docs/API.md">API</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/machine-fetch"><img src="https://img.shields.io/npm/v/machine-fetch?style=flat" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/machine-fetch?style=flat" alt="MIT license"></a>
</p>

---

`machineFetch` is a Fetch-compatible shell around payment clients you already use. Mppx or x402
still negotiates the protocol and creates credentials. `machineFetch` adds one place for spend
policy, currency metadata, balance checks, asset acquisition, and observability.

## Install

```bash
npm install machine-fetch
```

Install only the integrations you use:

```bash
npm install machine-fetch mppx viem
# or
npm install machine-fetch @x402/core @x402/fetch @x402/evm viem
```

## Quick Start

```ts
import { machineFetch } from 'machine-fetch'
import { fromMppx } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'

const mppx = Mppx.create({
  methods: [tempo({ account })],
  polyfill: false,
})

const fetchPaid = machineFetch({
  payment: fromMppx(mppx),
  policy: {
    allowedOrigins: ['https://api.example.com'],
    maxPayment: { amount: '0.25', currency: 'USD' },
  },
})

const response = await fetchPaid('https://api.example.com/data')
```

The call is ordinary Fetch: initial request, payment challenge, local policy/funding, credential,
retry. Free endpoints remain ordinary requests.

## Existing Clients

### Existing x402 client

```ts
import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { machineFetch } from 'machine-fetch'
import { fromX402 } from 'machine-fetch/x402'

const x402 = new x402Client()
  .register('eip155:8453', new ExactEvmScheme(account))

const fetchPaid = machineFetch({
  payment: fromX402(x402),
  policy: { maxAtomicAmount: 100_000n },
})
```

All registrations, extensions, selection policy, spend controls, and lifecycle hooks on `x402`
remain active.

### Mppx client that speaks MPP and x402

```ts
import { Mppx, evm, tempo } from 'mppx/client'
import { machineFetch } from 'machine-fetch'
import { fromMppx } from 'machine-fetch/mppx'

const mppx = Mppx.create({
  methods: [tempo({ account, autoSwap: true }), evm({ account })],
  polyfill: false,
})

const fetchPaid = machineFetch({
  payment: fromMppx(mppx),
  policy: { allowedProtocols: ['mpp', 'x402'] },
})
```

Mppx handles both wire protocols. It prefers native MPP when both are offered and can pay x402
exact EVM requirements through its EVM method.

## Funding

Payment sources run after a challenge is selected and before its credential is created.

```ts
const fetchPaid = machineFetch({
  payment: fromX402(x402),
  sources: [
    evmPayWith({
      tokens: [requestedToken],
      payWith: [usdc],
      routes: [trustedRoute],
      getClient,
    }),
  ],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  },
})
```

`evmPayWith` uses Viem token definitions as currency metadata. It checks the requested ERC-20
balance first, then asks only caller-configured routes for exact-output quotes. It never trusts
server-provided routers or calldata.

Tempo Mppx clients should normally use `tempo({ autoSwap: true })`: Mppx can compose the swap and
payment atomically. `evmPayWith` is for EVM clients where acquisition is a separate pre-funding
transaction.

## Examples

| Example | Purpose |
| --- | --- |
| [`existing-x402.ts`](./examples/existing-x402.ts) | Wrap an official x402 client |
| [`mppx-x402.ts`](./examples/mppx-x402.ts) | One Mppx client for native MPP and x402 |
| [`tempo-autoswap.ts`](./examples/tempo-autoswap.ts) | Atomic Tempo auto-swap through Mppx |
| [`evm-pay-with.ts`](./examples/evm-pay-with.ts) | Viem currencies and a trusted exact-output route |
| [`custom-source.ts`](./examples/custom-source.ts) | Bring a treasury, exchange, or custom wallet |

## Design

- Payment clients own protocol negotiation and credential creation.
- Sources own balances and asset acquisition.
- Policy runs before signing and fails closed when a display-value limit cannot be evaluated.
- Integrations are optional subpath imports; the core has no runtime dependency on Mppx, x402, or Viem.
- `fetchPaid(url, { payment: false })` and `fetchPaid.raw(...)` provide explicit bypasses.

See the [complete public API](./docs/API.md) and [security model](./SECURITY.md).

## License

[MIT](./LICENSE)
