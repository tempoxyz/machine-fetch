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
import { getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const ousdAddress = process.env.OUSD_ADDRESS
if (!ousdAddress) throw new Error('OUSD_ADDRESS is required')
const ousd = getAddress(ousdAddress)

const mppx = Mppx.create({
  methods: [
    tempo({
      account,
      autoSwap: { tokenIn: [ousd], slippage: 0.5 },
    }),
  ],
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
retry. If the account holds OUSD but the service requests another USD-denominated TIP-20, Mppx
prepends an exact-output Tempo DEX swap and submits the swap plus payment atomically. Free endpoints
remain ordinary requests.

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
import { getAddress } from 'viem'

const ousdAddress = process.env.OUSD_ADDRESS
if (!ousdAddress) throw new Error('OUSD_ADDRESS is required')
const ousd = getAddress(ousdAddress)

const mppx = Mppx.create({
  methods: [
    tempo({ account, autoSwap: { tokenIn: [ousd], slippage: 0.5 } }),
    evm({ account }),
  ],
  polyfill: false,
})

const fetchPaid = machineFetch({
  payment: fromMppx(mppx),
  policy: { allowedProtocols: ['mpp', 'x402'] },
})
```

Mppx handles both wire protocols. It prefers native MPP when both are offered, atomically swaps
OUSD for the requested Tempo payment token when needed, and pays x402 exact EVM requirements
through its EVM method.

## Funding

Payment sources run after a challenge is selected and before its credential is created.

For OUSD-funded Tempo agents, keep the swap inside Mppx:

```ts
const fetchPaid = machineFetch({
  payment: fromMppx(
    Mppx.create({
      methods: [
        tempo({
          account,
          autoSwap: {
            tokenIn: [ousd],
            slippage: 0.5,
          },
        }),
      ],
      polyfill: false,
    }),
  ),
  policy: { maxPayment: { amount: '0.25', currency: 'USD' } },
})
```

`tokenIn` makes OUSD the preferred funding asset. Mppx checks the requested TIP-20 balance first;
when it is short, it quotes the exact output on Tempo's stablecoin DEX and batches approval, swap,
and payment in one transaction. Use the deployed OUSD address for the selected Tempo network.

For non-Tempo EVM clients, acquisition can instead be a separate pre-funding transaction:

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

`evmPayWith` is for EVM clients where acquisition is a separate pre-funding transaction.

## Examples

| Example | Purpose |
| --- | --- |
| [`tempo-autoswap.ts`](./examples/tempo-autoswap.ts) | Atomic OUSD-to-payment-token swap on Tempo |
| [`mppx-x402.ts`](./examples/mppx-x402.ts) | OUSD-funded Tempo MPP plus x402 in one Mppx client |
| [`existing-x402.ts`](./examples/existing-x402.ts) | Wrap an official x402 client |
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
