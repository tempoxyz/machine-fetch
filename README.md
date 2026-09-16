<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/machine-fetch-wordmark-dark.png">
    <img src="./docs/assets/machine-fetch-wordmark-light.png" alt="Machine Fetch" width="408">
  </picture>
</h1>

<p align="center"><b>A programmable Fetch wrapper for machine-paid APIs.</b></p>

<p align="center">
  <a href="#install">Install</a> · <a href="#quick-start">Quick Start</a> · <a href="#existing-clients">Existing Clients</a> · <a href="#funding">Funding</a> · <a href="./docs/API.md">API</a> · <a href="./SPEC.md">Spec</a>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

---

`machineFetch` is a Fetch-compatible shell around payment clients you already use. Mppx or x402
still negotiates the protocol and creates credentials. `machineFetch` adds one place for spend
policy, currency metadata, balance checks, asset acquisition, and observability.

## Install

Requires Node.js 18 or newer and an ES module project.

```bash
npm install machine-fetch
```

Install only the integrations you use:

```bash
npm install machine-fetch mppx viem
# or
npm install machine-fetch @x402/core @x402/fetch @x402/evm viem
# or, for Privy-managed wallets and swaps
npm install machine-fetch @privy-io/node viem
```

## Quick Start

```ts
import { mppxFetch } from 'machine-fetch/mppx'
import { tempoDex } from 'machine-fetch/tempo'
import { tempo } from 'mppx/client'
import { getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)
const ousdAddress = process.env.OUSD_ADDRESS
if (!ousdAddress) throw new Error('OUSD_ADDRESS is required')
const ousd = getAddress(ousdAddress)

const fetchPaid = mppxFetch({
  methods: [
    tempo({ account }),
  ],
  funders: [tempoDex({ inputs: [ousd] })],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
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
import { x402Fetch } from 'machine-fetch/x402'

const x402 = new x402Client()
  .register('eip155:8453', new ExactEvmScheme(account))

const fetchPaid = x402Fetch(x402, { policy: { maxPayment: 100_000n } })
```

All registrations, extensions, selection policy, spend controls, and lifecycle hooks on `x402`
remain active.

### Mppx client that speaks MPP and x402

```ts
import { evm, tempo } from 'mppx/client'
import { mppxFetch } from 'machine-fetch/mppx'
import { getAddress } from 'viem'

const ousdAddress = process.env.OUSD_ADDRESS
if (!ousdAddress) throw new Error('OUSD_ADDRESS is required')
const ousd = getAddress(ousdAddress)

const fetchPaid = mppxFetch({
  methods: [
    tempo({ account, autoSwap: { tokenIn: [ousd], slippage: 0.5 } }),
    evm({ account }),
  ],
  policy: { maxPayment: 1_000_000n },
})
```

Mppx handles both wire protocols. It prefers native MPP when both are offered, atomically swaps
OUSD for the requested Tempo payment token when needed, and pays x402 exact EVM requirements
through its EVM method.

## Funding

Funders run after a challenge is selected and before its credential is created.

Defaults are conservative and inspectable: same-currency only, 100 bps maximum slippage, 30-second
funding deadline, and four concurrent quote calls for EVM and relay routes. Named adapters
are never enabled implicitly.

For OUSD-funded Tempo agents, use the named canonical Tempo DEX route:

```ts
const fetchPaid = mppxFetch({
  methods: [tempo({ account })],
  funders: [tempoDex({ inputs: [ousd] })],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  },
})
```

`inputs` makes OUSD the preferred funding asset. Mppx checks the requested TIP-20 balance first;
when it is short, it quotes the exact output on Tempo's stablecoin DEX and batches approval, swap,
and payment in one transaction. The route derives Mppx slippage from `maxSlippageBps`, so there is
one policy value. `inputs` replaces the input allowlist. With no `inputs`, canonical pathUSD and Tempo USDC are used.

For non-Tempo EVM clients, acquisition can instead be a separate pre-funding transaction:

```ts
const fetchPaid = x402Fetch(x402, {
  funders: [
    evmFund({
      outputs: [requestedToken],
      inputs: [usdc],
      routes: [trustedRoute],
      client,
    }),
  ],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  },
})
```

`evmFund` uses Viem token definitions as currency metadata. It checks the requested ERC-20
balance first, then asks all caller-configured routes for exact-output quotes, four at a time by
default. One failing route cannot suppress other quotes. It never trusts server-provided routers
or calldata.

`evmFund` is for EVM clients where acquisition is a separate pre-funding transaction.

### Privy wallets and swaps

`machine-fetch/privy` connects Privy server wallets to same-chain EVM funding and resumable
cross-chain funding. Create the payment signer with Privy's `createViemAccount`; machine-fetch does
not handle or copy its authorization material.

```ts
import { createViemAccount } from '@privy-io/node/viem'
import { evmFund } from 'machine-fetch/evm'
import { privySwap } from 'machine-fetch/privy'

const account = createViemAccount(privy, { walletId: wallet.id, address: wallet.address })
const funding = evmFund({
  outputs: [requestedToken],
  inputs: [ousd],
  routes: [privySwap({ client: privy, wallet })],
  client: () => viemClient,
  account: account.address,
})
```

Privy execution is explicitly `provider-managed`: quotes are estimates, and Privy applies
`maxSlippageBps` to a fresh exact-output execution rather than accepting machine-fetch's
`maxAmountIn`. The funder still verifies the acquired balance and reports both
`estimatedAmountIn` and actual `amountIn`. A `maxFundingSpend` policy rejects this mode because it
cannot provide a hard pre-execution input or fee ceiling.

Use `privyRoute({ client, wallet })` inside `relayFund` for cross-chain routes. Configure a durable
operation store and stable ID as for other resumable routes; the Privy wallet-action ID is persisted
and polled before the destination balance is verified.

### Cross-chain auto-swap: Tempo OUSD to Base USDC

`relayFund` provides the shared exact-output relay flow. `tempoOusd()` and `baseUsdc()` fill chain,
asset, currency, decimal, network, and account metadata. Applications explicitly install trusted
routes; `relayProtocol()` is the included Relay Protocol adapter.

```ts
const source = relayFund({
  from: tempoOusd({ account: tempoAccount.address, asset: ousd }),
  to: baseUsdc(baseAccount.address),
  routes: [relayProtocol({ execute })],
  balance,
})
```

Relay quotes are attempted independently with concurrency four and a ten-second per-route
timeout by default. Invalid, expired, timed-out, or failed quotes are isolated; the cheapest live
quote executes once, and the destination balance is independently verified before credential
creation. A timeout after submission is ambiguous; reconcile its stable operation ID before
retrying. `execute` is deliberately required because it controls
wallet signing, step submission, and terminal status confirmation; it is the application's explicit
Relay Protocol trust boundary.

For transfers that must survive process restarts, use `resumableRelayProtocol` with a durable
operation store, a stable operation ID, and separate submission/status callbacks. Add
`policy.maxFundingSpend` to cap source spend and gas independently of the API payment price.
The returned funder also offers explicit `ensureBalance({ minimum, target, operationId, policy })`
top-ups. See the [resumable funding API](./docs/API.md#resumable-routes-and-funding-budgets) for
the complete contracts and compatibility requirements.

See the dependency-injected factories for an [existing x402 client](./examples/cross-chain-x402.ts) and an
[Mppx client speaking x402](./examples/cross-chain-mppx.ts).

The same source can extend Mppx's existing curl-like CLI; `machine-fetch` does not add another
executable:

```ts
// mppx.config.ts
import { defineConfig } from 'mppx/cli'
import * as Mppx from 'machine-fetch/mppx'

export default defineConfig({
  extensions: [Mppx.extension({ funders: [tempoToBaseRelay], policy })],
})
```

```bash
mppx --config ./mppx.config.ts https://api.example.com/base-usdc-resource
```

The direct Mppx integration supports `mppx@0.9.1`; CLI lifecycle extensions require an Mppx release
whose `defineConfig` supports `extensions`.

Mppx keeps challenge selection, accounts, signing, sessions, output, and exit behavior. The
extension applies machine-fetch policy and prepares Base USDC immediately before Mppx signs the
x402 credential. Existing object credential context is preserved and merged with any context from
the funder. Use `compose` when a payment method needs custom composition.
See the [Tempo OUSD configuration factory](./examples/mppx-cross-chain.config.ts).

## Examples

Start with the [client integration guide](./docs/INTEGRATIONS.md) for transport injection, typed
errors, lifecycle handling, and cross-chain composition. Cross-chain and custom funding examples
export factories that accept your trusted wallet/provider dependencies.

Four runnable swap examples. Each deploys local chains, tokens, liquidity, and a paid HTTP
server. No wallet setup, faucet, or public RPC is required. Run all four with `pnpm test:e2e`. See [setup and prerequisites](./examples/README.md).

| Level | Example | Purpose |
| --- | --- | --- |
| Basic | [Swap and pay on Tempo](./examples/swap-and-pay/) | Atomic pathUSD → USDC swap and payment |
| Basic | [Swap with spending limits](./examples/swap-with-limits/) | Successful swap and deterministic payment-policy rejection |
| Intermediate | [Swap to pay an x402 API](./examples/swap-x402/) | Local Uniswap V3 swap followed by real x402 settlement |
| Intermediate | [Cross-chain swap and pay](./examples/cross-chain-swap/) | Local Tempo pathUSD → EVM USDC through an inventory relay |

Existing integration snippets and the [testnet inventory-relay demo](./examples/tempo-testnet-mpp-x402/)
remain in `examples/`.

## Design

- Payment clients own protocol negotiation and credential creation.
- Funders own balance checks and asset preparation; routes own concrete acquisition execution.
- Policy runs before signing and fails closed when a display-value limit cannot be evaluated.
- Integrations are optional subpath imports; the core has no runtime dependency on Mppx, x402, or Viem.
- `fetchPaid.raw(...)` explicitly bypasses payment handling.

See the [complete public API](./docs/API.md), [behavioral specification](./SPEC.md), and
[security model](./SECURITY.md).

## License

[MIT](./LICENSE)
