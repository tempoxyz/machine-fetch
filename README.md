<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/wordmark-dark.svg">
    <img src="./docs/assets/wordmark-light.svg" alt="Machine Fetch" height="56">
  </picture>
</h1>

<p align="center"><b>Fetch designed for agentic payments.</b></p>

<p align="center">
  <a href="#install">Install</a> · <a href="#usage">Usage</a> · <a href="#walkthrough">Walkthrough</a> · <a href="./docs/API.md">API</a> · <a href="#examples">Examples</a>
</p>

> [!WARNING]
> machine-fetch is pre-1.0 and has not been audited. Any release before 1.0 may break the API.
> Always set `maxPayment`, and keep only what you can afford to lose in a paying wallet.

<details open>
<summary><b>Swap needed</b></summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/payment-flow-swap-dark.svg">
  <img src="./docs/assets/payment-flow-swap-light.svg" alt="fetch, 402 challenge, policy check, funder swaps pathUSD to USDC, sign, 200." width="100%">
</picture>
</details>

<details>
<summary><b>Already funded</b></summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/payment-flow-direct-dark.svg">
  <img src="./docs/assets/payment-flow-direct-light.svg" alt="fetch, 402 challenge, policy check, sign, 200. No funder runs." width="100%">
</picture>
</details>

<details>
<summary><b>Over limit</b></summary>
<br>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/payment-flow-reject-dark.svg">
  <img src="./docs/assets/payment-flow-reject-light.svg" alt="fetch, 402 challenge, policy rejects with LimitExceededError before anything is signed." width="100%">
</picture>
</details>

`machine-fetch` adds spending limits and automatic funding to [mppx](https://github.com/wevm/mppx), which pays both MPP and [x402](https://github.com/coinbase/x402) endpoints. Make a Fetch request; the client pays, and funders swap or bridge when the wallet holds the wrong token.

## Features

- **[Drop-in Fetch](#usage)**: same signature as `fetch`; free endpoints are ordinary requests
- **[Spending limits](#spending-limits)**: payments over the limit are rejected before anything is signed
- **[Budgets and receipts](#budgets-and-receipts)**: cap total spend across concurrent requests with `Budget.create` (pass it as `authorize`), observe completed payments and their receipts with `onPaymentComplete` / `MachineFetch.receipt`, and compare funding routes before paying with `Payment.quote`
- **[Automatic swaps](#funding)**: pay in USDC.e while holding pathUSD, atomically on Tempo through mppx's `autoSwap`, or through your own EVM routes
- **[Cross-chain funding](#cross-chain-funding)**: bridge through Relay Protocol, Stargate, or Privy, from one or several source accounts, choosing the cheapest eligible quote
- **[Crash recovery](#crash-recovery)**: persist an operation ID so a retry never funds twice; payment idempotency needs server support
- **[Typed errors](#typed-errors)**: one class per failure, such as `Policy.LimitExceededError`

## Install

Requires Node.js 22+ and ESM. Types support TypeScript 5.0+.

```sh
npm i machine-fetch mppx viem
```

Install `mppx` only when you use `machine-fetch/mppx`.

## Usage

### mppx

```ts
import { MppxFunder } from 'machine-fetch/mppx'
import { Budget, Mppx, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.TEMPO_PRIVATE_KEY as `0x${string}`)

const mppx = Mppx.create({
  methods: [tempo.charge({ account })],
  maxPayment: { value: '0.25', currency: 'USD' },
  authorize: Budget.create({ total: { value: '5', currency: 'USD' } }),
  // `funding`: an EvmFunder or CrossChainFunder (see Funding below).
  funders: [MppxFunder.from({ funders: [funding], payer: account.address, maxSlippageBps: 50 })],
  // Pay once per request; mppx otherwise pays each new 402 a paid retry gets, up to three times.
  maxPaymentRetries: 1,
  polyfill: false,
})

const response = await mppx.fetch('https://api.example.com/data')
```

```sh
node pay.js
# → 402       0.10 USDC
# → funder    swaps into USDC before mppx signs
# → 200 OK
```

mppx owns the paid request: `maxPayment` and `authorize` cap every payment before anything is signed. `MppxFunder.from` adds machine-fetch funders, which mppx runs after its limits pass and before it signs, under machine-fetch's funding policy (`maxSlippageBps`, `sameCurrencyOnly`, `maxFundingSpend`, `deadlineMs`). `maxPayment` bounds each payment, and mppx pays again when a paid retry gets another `402`, so set `maxPaymentRetries: 1` to fund and sign one payment per request. Create the client with `polyfill: false` so only `mppx.fetch` pays.

### Paying x402 endpoints

mppx pays both MPP and x402 challenges. Add the `evm` method and x402 offers are paid on EVM chains, under the same limits. A USD limit needs trusted currency and decimals: Tempo's stablecoins are built in, and mppx's `tokens` vouches for others, such as USDC:

```ts
import { evm, Mppx, tempo } from 'mppx/client'
import { usdc } from 'viem/tokens'

const mppx = Mppx.create({
  methods: [tempo.charge({ account }), evm({ account })],
  maxPayment: { value: '1', currency: 'USD' },
  // Trusted metadata: USDC is USD with 6 decimals.
  tokens: [usdc],
  maxPaymentRetries: 1,
  polyfill: false,
})
```

<details>
<summary>Already using Coinbase's <code>@x402/fetch</code>?</summary>
<br>

Adapt your configured client instead. Its registered schemes and hooks stay active:

```sh
npm i machine-fetch @x402/core @x402/fetch @x402/evm viem
```

```ts
import { MachineFetch } from 'machine-fetch'
import { Evm } from 'machine-fetch/evm'
import { X402Fetch } from 'machine-fetch/x402'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

const fetchPaid = MachineFetch.create({
  client: X402Fetch.client(x402),
  maxPayment: { value: '0.10', currency: 'USD' },
  tokens: [Evm.token({ token: usdc, chainId: base.id })],
})
```

</details>

## Walkthrough

### How it fits together

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.svg">
  <img src="./docs/assets/architecture-light.svg" alt="Your app calls MachineFetch.create, which pays the API over MPP or x402 after checking the policy, which calls funders when needed." width="100%">
</picture>

`MachineFetch.create` wraps a protocol client, such as an official x402 client through `X402Fetch.client`. The policy caps every payment before anything is signed, and funders acquire the token when the wallet doesn't hold it. mppx enforces its own limits, so with mppx, `MppxFunder.from` plugs the same funders into `Mppx.create`.

### Spending limits

The policy rejects any payment above the limit before anything is signed. Its fields sit directly in the options. A `Policy.Money` limit covers one currency across tokens, and applies only to payments whose currency and decimals a matching funder or a configured token vouches for; the server's own claims are never trusted. Build that metadata from a Viem token with `Evm.token`. A `Policy.AssetAmount` list instead caps each asset in its own units and rejects every other asset; build one from Viem tokens with `Evm.amount`.

```ts
import { MachineFetch } from 'machine-fetch'
import { Evm } from 'machine-fetch/evm'
import { X402Fetch } from 'machine-fetch/x402'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

MachineFetch.create({
  client: X402Fetch.client(x402),
  maxPayment: { value: '0.25', currency: 'USD' },  // or [Evm.amount({ token, chainId, value })]
  tokens: [Evm.token({ token: usdc, chainId: base.id })], // trusted metadata for Base USDC
  maxSlippageBps: 50,                                // default 100
  deadlineMs: 30_000,                                // default 30_000; cross-chain 300_000
})
```

```sh
node pay.js https://api.example.com/expensive
# → onPaymentFailed  Policy.LimitExceededError: Payment exceeds maxPayment
```

With mppx, set `maxPayment` and `tokens` on `Mppx.create`, and the funding fields on `MppxFunder.from`.

### Budgets and receipts

A `Budget` caps total spend across every request it authorizes, concurrent ones included. Each payment reserves its amount before funding, and one that doesn't fit what remains is rejected with `Policy.LimitExceededError`.

```ts
import { Budget, MachineFetch } from 'machine-fetch'
import { X402Fetch } from 'machine-fetch/x402'

const budget = Budget.create({ total: { value: '5', currency: 'USD' } })

const fetchPaid = MachineFetch.create({
  client: X402Fetch.client(x402),
  maxPayment: { value: '0.25', currency: 'USD' },
  authorize: budget,
  onPaymentComplete: ({ operationId, transactionHash }) => record(operationId, transactionHash),
})

const response = await fetchPaid('https://api.example.com/data')
const receipt = MachineFetch.receipt(response) // server data: check the chain before crediting
console.log(budget.remaining())
```

With mppx, pass mppx's own `Budget.create` from `mppx/client` as `authorize` to `Mppx.create`, and read receipts with `Spend.readReceipt(response)`.

### Funding

On Tempo, mppx's `tempo.charge({ autoSwap })` swaps atomically with the payment, with no funder; mppx refuses it while `maxPayment`, `authorize`, or `funders` is set, so cap that client with the method's `maxAmount` instead. Funders run only when the wallet doesn't hold the requested token: the EVM funder swaps on the same chain; the cross-chain funder bridges through a route and records progress in an operation store.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/funding-dark.svg">
  <img src="./docs/assets/funding-light.svg" alt="Funders: EvmFunder swaps on the same chain; CrossChainFunder bridges through RelayProtocolRoute or PrivyRoute.crossChain and records progress in an operation store." width="100%">
</picture>

| Interface | Use |
| --- | --- |
| [`EvmFunder.create`](./docs/API.md#evmfundercreate) | Swap ERC-20 tokens before payment through trusted routes |
| [`CrossChainFunder.create`](./docs/API.md#crosschainfundercreate) | Acquire the payment token on another chain |
| [`RelayProtocolRoute.create`](./docs/API.md#relayprotocolroutecreate) | Cross-chain route through Relay Protocol, signed with Viem clients |
| [`StargateRoute.create`](./docs/API.md#stargateroutecreate) | Cross-chain route from Tempo through Stargate's OFT, signed with Viem clients |
| [`PrivyRoute.evm` / `PrivyRoute.crossChain`](./docs/API.md#privyroute) | Fund through Privy wallet actions |

### Cross-chain funding

```ts
import { CrossChainFunder, RelayProtocolRoute } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { FileStore } from 'machine-fetch/stores'
import { createClient, http } from 'viem'
import { base, tempo } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'

const tempoClient = createClient({ account, chain: tempo, transport: http() })
const baseClient = createClient({ chain: base, transport: http() })

CrossChainFunder.create({
  from: Evm.tokenAccount({ token: ousd, chainId: tempo.id, owner: account.address }),
  to: Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account.address }),
  routes: [
    RelayProtocolRoute.create({ clients: { [tempo.id]: tempoClient, [base.id]: baseClient } }),
  ],
  operations: FileStore.create({ directory: './private/operations' }),
})
```

The route checks each Relay quote against a recomputed order, caps gas before signing, signs with `tempoClient`, and polls Relay until Base confirms delivery. The funder reads the Base USDC balance through `baseClient`. To use your own signer, pass `submit`, `guarantees`, or `status`.

Pass a list as `from` to fund from several source accounts; the funder takes the cheapest eligible quote. The funder's `quote` previews routes and costs without moving funds, and Relay and Stargate routes honor access-key spending limits (`spendLimit`). Built-in stores keep operations until you prune settled ones with `prune({ completedBefore })`.

### Crash recovery

Every paid request runs under an operation ID. Pass your own in the request init, the way mppx takes `context`, and persist it first; a retry under the same ID resumes funding instead of funding again. `operationId` is never sent to the paid server, so whether a retried request is charged again is up to the server. One wrapper signs at most one payment per operation ID; set `allowRepay` to pay again under it. With mppx, `MppxFunder.from({ operationId })` returns the persisted ID for each payment.

```ts
const operationId = crypto.randomUUID()
await orders.save({ orderId, operationId })

const response = await fetchPaid('https://api.example.com/order', {
  method: 'POST',
  body,
  operationId,
})
```

```sh
node retry.js
# → operation 7f3c… found in store, reconciling
# → 200 OK  (funded once)
```

### Typed errors

Every failure has its own class with a literal, namespaced `name`, in the style of viem and mppx; narrow with `instanceof` or on `name`. Each carries a one-line `shortMessage`, a `hint` with the next step, a `docsUrl` to its own entry in the API reference, and `walk()` to search its `cause` chain. Funders must raise `Funder.FundingRecoveryError` whenever funds may have moved, so every other error means nothing left the wallet.

| Class | Funds | Next step |
| --- | --- | --- |
| `Policy.LimitExceededError` | untouched | Raise `maxPayment`, or skip the request |
| `Policy.InvalidPaymentError` | untouched | The server sent a challenge that cannot be evaluated |
| `Funder.NoRouteError` | untouched | Add a funder or route for the payment token |
| `Funder.InsufficientFundsError` | untouched | Top up one of the funder's input tokens |
| `Funder.SourceBalanceError` | untouched | Top up the funding account with `required - held` of `asset` |
| `Funder.FundingLimitError` | untouched | Raise `maxFundingSpend` for `asset` to at least `required` |
| `Funder.FundingError` | untouched | Retry under the same operation ID |
| `Funder.FundingRecoveryError` | may have moved | Reconcile `error.operationId` before retrying |
| `CrossChainFunder.OperationMismatchError` | untouched | Reconcile `error.operation.id` with `recover`, then use a new operation ID |
| `Errors.OperationStoreError` | unknown | Fix the store, then retry under the same operation ID |
| `Errors.InvalidConfigurationError` | untouched | Fix the options or API usage |
| `MachineFetch.DisposedError` | untouched | Create a new client |

`Policy.LimitExceededError` and `Policy.InvalidPaymentError` share the `Policy.PaymentPolicyError` base; the funding errors share `Funder.FundingError`. A `Funder.NoRouteError` keeps each route's refusal as its `cause`; `Funder.cheapestRefusal(error)` returns the `FundingLimitError` or `SourceBalanceError` needing the least, so an application can name the fix. Each function's `ErrorType`, such as `Payment.plan.ErrorType`, lists the errors it can raise, narrowed by `name`.

```ts
import { Funder, Policy } from 'machine-fetch'

try {
  await fetchPaid(url, { operationId })
} catch (error) {
  if (error instanceof Funder.FundingRecoveryError) await reconcile(error.operationId)
  else if (error instanceof Policy.LimitExceededError) skip(error.shortMessage)
  else throw error
}
```

```sh
node pay.js https://api.example.com/expensive
# → Policy.LimitExceededError: Payment exceeds maxPayment
# →
# → Hint: Raise `maxPayment`, or skip the request.
# → Docs: https://github.com/tempoxyz/machine-fetch/blob/main/docs/API.md#class-policylimitexceedederror
# → Version: machine-fetch@0.4.1
```

## Examples

| Example | Demonstrates |
| --- | --- |
| [Swap and pay on Tempo](https://github.com/tempoxyz/machine-fetch/tree/main/examples/swap-and-pay/) | Atomic pathUSD → USDC swap and payment |
| [Spending limits](https://github.com/tempoxyz/machine-fetch/tree/main/examples/swap-with-limits/) | Successful payment and policy rejection |
| [Access key limits](https://github.com/tempoxyz/machine-fetch/tree/main/examples/swap-with-key-limit/) | Auto-swap within a Tempo access key's spending limit |
| [Uniswap + x402](https://github.com/tempoxyz/machine-fetch/tree/main/examples/swap-x402/) | Swap USDT into USDC, then pay |
| [Cross-chain + x402](https://github.com/tempoxyz/machine-fetch/tree/main/examples/cross-chain-swap/) | Tempo → EVM funding through a local relay |
| [Stargate + x402](https://github.com/tempoxyz/machine-fetch/tree/main/examples/stargate-bridge/) | Tempo → EVM funding through a local Stargate OFT |

Each runs locally with Docker Compose: `pnpm example:swap-and-pay`, `example:swap-with-limits`,
`example:swap-with-key-limit`, `example:swap-x402`, `example:cross-chain-swap`, or
`example:stargate-bridge`; `pnpm test:e2e` runs all six. See [setup](./examples/README.md).

## Development

Run `pnpm check`, `pnpm test`, and `pnpm build`. Tests are colocated with implementations;
Vitest projects separate unit, local HTTP integration, fixture, and verification tests.
Use `pnpm test:integration` or `pnpm test:verification` for a partial run. See
[CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.

Documentation is plain Markdown: [`SPEC.md`](./SPEC.md) states required behavior,
[`docs/API.md`](./docs/API.md) is the reference, [`docs/INTEGRATIONS.md`](./docs/INTEGRATIONS.md)
holds guides, and [`SECURITY.md`](./SECURITY.md) describes the trust model. `docs/API.md` is
generated from TSDoc with `pnpm docs:api`, and the README images with `pnpm docs:diagrams`.
`pnpm check:docs` fails when either is stale, when a `ts` snippet in this README or the guides
does not type-check, or when a relative link or anchor is broken.

Each public module is one file in `src/modules/`, re-exported by one of six flat entries in
`src/entries/`: the root, `machine-fetch/mppx`, `machine-fetch/x402`, `machine-fetch/evm`,
`machine-fetch/cross-chain`, and `machine-fetch/stores`.
Shared contracts live in
`src/interfaces/`; implementations live in `src/core/`, `src/adapters/`, `src/funders/`,
`src/routes/`, and `src/stores/`. See the
[opt-in mainnet verification guide](./scripts/verify/README.md) for the resumable matrix runner,
wallet registry, and spending cap.

## License

Licensed under either of [Apache License, Version 2.0](./LICENSE-APACHE) or [MIT license](./LICENSE-MIT) at your option.
