<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tempoxyz/machine-fetch/main/docs/assets/machine-fetch-wordmark-dark.png">
    <img src="https://raw.githubusercontent.com/tempoxyz/machine-fetch/main/docs/assets/machine-fetch-wordmark-light.png" alt="Machine Fetch" width="408">
  </picture>
</h1>

<p align="center"><b>Fetch designed for agents, with automatic payments, swaps, and spending limits.</b></p>

<p align="center">
  <a href="./docs/API.md">Documentation</a> · <a href="#install">Install</a> · <a href="#quick-start">Quick Start</a> · <a href="#examples">Examples</a>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

---

`machine-fetch` adds spending limits and automatic funding to [Mppx](https://github.com/wevm/mppx)
and [x402](https://github.com/coinbase/x402) clients. Make a Fetch request; the client handles payment,
and configured funders acquire the requested token when needed.

**Terms.** [MPP](https://mpp.dev) is the Machine Payments Protocol, and Mppx is its TypeScript
client. Tempo is a stablecoin payments chain whose TIP-20 tokens include pathUSD, USDC, and OUSD.
Networks use [CAIP-2](https://chainagnostic.org/CAIPs/caip-2) identifiers such as `eip155:8453`
(Base). Amounts in limits are atomic units unless written as a decimal `Money` string.

## Install

Requires Node.js 22+ and ESM. Install the integration you use:

```bash
# Mppx
npm install machine-fetch mppx viem

# x402
npm install machine-fetch @x402/core @x402/fetch @x402/evm viem
```

`mppx`, `viem`, `@x402/core`, and `@x402/fetch` are optional peer dependencies: install the ones
for the adapter you import. `@x402/evm` is not used by machine-fetch; it provides the
`ExactEvmScheme` your x402 client registers. For Privy-managed wallets, also install
`@privy-io/node` 0.20 or later alongside either adapter.

## Quick Start

Pay an API over Tempo with automatic stablecoin swaps and a $0.25 payment limit:

```ts
import { mppxFetch } from 'machine-fetch/adapters/mppx'
import { tempoDexFunder } from 'machine-fetch/funders/tempo'
import { tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)

const fetchPaid = mppxFetch({
  methods: [tempo.charge({ account })],
  funders: [tempoDexFunder()],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  },
})

const response = await fetchPaid('https://api.example.com/data')
```

The policy rejects any payment above $0.25 before anything is signed. A `Money` limit compares
only payments whose currency and decimals a funder resolved from trusted token metadata, so it also
rejects payments that `tempoDexFunder` does not resolve, such as another token or chain; use
per-asset limits for those. `tempoDexFunder()` defaults to pathUSD and USDC on Tempo mainnet. When a swap is needed, it executes atomically with the payment.
Set `preferredInputs` and `outputs` to use other supported tokens.

### Existing x402 client

Wrap your configured client, keeping its registered schemes and hooks:

```ts
import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { x402Fetch } from 'machine-fetch/adapters/x402'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

const account = privateKeyToAccount(process.env.EVM_PRIVATE_KEY as `0x${string}`)
const x402 = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(account))

const fetchPaid = x402Fetch(x402, {
  policy: {
    maxPayment: [
      { network: `eip155:${base.id}`, asset: usdc.addresses[base.id], amount: 100_000n },
    ],
  },
})

const response = await fetchPaid('https://api.example.com/data')
```

The limit is per asset, in atomic units: `100_000n` is $0.10 of Base USDC, and payments in any
other asset are rejected. Both wrappers accept standard Fetch arguments, and free endpoints work as
ordinary Fetch requests. Call `fetchPaid.dispose()` when finished; later calls reject.

To make funding resumable after a crash, persist an operation ID and send the request through
`fetchPaid.withOperation(operationId)`. Errors carry a stable `code`, such as `LIMIT_EXCEEDED`; see
[crash recovery and typed failures](./docs/INTEGRATIONS.md#recover-funding-after-a-crash).

## Funding

Add funders to either wrapper's `funders` array. Routes and wallets are configured by your app.

| Interface | Use |
| --- | --- |
| [`tempoDexFunder`](./docs/API.md#machine-fetchfunderstempo) | Atomic Tempo swaps via the Stablecoin DEX (Mppx) |
| [`evmFunder`](./docs/API.md#machine-fetchfundersevm) | Swap ERC-20 tokens before payment through trusted routes |
| [`crossChainFunder`](./docs/API.md#machine-fetchfunderscross-chain) | Acquire the payment token on another chain |
| [`relayProtocolRoute`](./docs/API.md#machine-fetchroutesrelay-protocol) | Cross-chain route through Relay Protocol |
| [`privyEvmRoute` / `privyCrossChainRoute`](./docs/API.md#machine-fetchroutesprivy) | Fund through Privy wallet actions |

Funders such as `crossChainFunder` deliver funds to a configured account. Set `payer` on the
wrapper to the account that signs payments, and they reject a payment before any funds move when the
two differ. Public names follow one pattern, `<scope><Kind>`; see [Naming](./SPEC.md#naming).

See the [integration guide](./docs/INTEGRATIONS.md) for client setup, custom transports,
cross-chain funding, and error handling. See the [API reference](./docs/API.md) for policy and lifecycle options.

## Operation storage

Cross-chain funding requires an operation store. Choose an included implementation:

```ts
import { localStorageStore } from 'machine-fetch/stores/local-storage'

const operations = localStorageStore({ prefix: 'my-app:funding' })
// Pass operations to crossChainFunder({ operations, ... }).
```

For Node on local macOS/Linux filesystems, use `fileStore('./private/operations')` from
`machine-fetch/stores/file`. For disposable tests, use `memoryStore()` from
`machine-fetch/stores/memory`. Browser persistence uses Web Locks to coordinate tabs; browser
site-data clearing can erase records. See [store behavior and limits](./docs/API.md#operation-stores).

## Examples

| Example | Demonstrates |
| --- | --- |
| [Swap and pay on Tempo](https://github.com/tempoxyz/machine-fetch/tree/main/examples/swap-and-pay/) | Atomic pathUSD → USDC swap and payment |
| [Spending limits](https://github.com/tempoxyz/machine-fetch/tree/main/examples/swap-with-limits/) | Successful payment and policy rejection |
| [Uniswap + x402](https://github.com/tempoxyz/machine-fetch/tree/main/examples/swap-x402/) | Swap USDT into USDC, then pay |
| [Cross-chain + x402](https://github.com/tempoxyz/machine-fetch/tree/main/examples/cross-chain-swap/) | Tempo → EVM funding through a local relay |

Run all four locally with Docker Compose: `pnpm test:e2e`. See [setup](https://github.com/tempoxyz/machine-fetch/blob/main/examples/README.md).

## Development

Run `pnpm check`, `pnpm test`, and `pnpm build`. Tests are colocated with implementations;
Vitest projects separate unit, local HTTP integration, fixture, and verification tests.
Use `pnpm test:integration` or `pnpm test:verification` for a partial run.

Documentation is plain Markdown: [`SPEC.md`](./SPEC.md) states required behavior,
[`docs/API.md`](./docs/API.md) is the reference, [`docs/INTEGRATIONS.md`](./docs/INTEGRATIONS.md)
holds guides, and [`SECURITY.md`](./SECURITY.md) describes the trust model.

Shared contracts live in `src/interfaces/`; implementations live in `src/core/`,
`src/adapters/`, `src/funders/`, and `src/routes/`. Package subpaths mirror these directories; chain-neutral types are exported from `machine-fetch/interfaces`, and EVM/cross-chain types from `machine-fetch/interfaces/evm`.
See the [opt-in mainnet verification guide](https://github.com/tempoxyz/machine-fetch/blob/main/scripts/verify/README.md) for the resumable
matrix runner, wallet registry, and spending cap.

## License

[MIT](./LICENSE)
