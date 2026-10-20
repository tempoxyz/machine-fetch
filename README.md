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
  <img src="./docs/assets/payment-flow-reject-light.svg" alt="fetch, 402 challenge, policy rejects with LIMIT_EXCEEDED before anything is signed." width="100%">
</picture>
</details>

`machine-fetch` adds spending limits and automatic funding to [Mppx](https://github.com/wevm/mppx), which pays both MPP and [x402](https://github.com/coinbase/x402) endpoints. Make a Fetch request; the client pays, and funders swap or bridge when the wallet holds the wrong token.

## Features

- **[Drop-in Fetch](#usage)**: same signature as `fetch`; free endpoints are ordinary requests
- **[Spending limits](#spending-limits)**: payments over the limit are rejected before anything is signed
- **[Automatic swaps](#funding)**: pay in USDC while holding pathUSD, atomically on Tempo
- **[Cross-chain funding](#cross-chain-funding)**: bridge through Relay Protocol or Privy
- **[Crash recovery](#crash-recovery)**: persist an operation ID; a retry never pays twice
- **[Typed errors](#typed-errors)**: stable codes such as `LIMIT_EXCEEDED`

## Install

Requires Node.js 22+ and ESM.

```sh
npm i machine-fetch mppx viem
```

## Usage

### Mppx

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

```sh
node pay.js
# → payment.challenge   0.10 USDC
# → funding.complete    tempoDexFunder  pathUSD → USDC
# → payment.ready
# → 200 OK
```

### Paying x402 endpoints

Mppx pays both MPP and x402 challenges. Add the `evm` method and x402 offers are paid on EVM chains, under the same policy:

```ts
import { evm, tempo } from 'mppx/client'
import { base, tempo as tempoChain } from 'viem/chains'
import { pathusd, usdc } from 'viem/tokens'

const fetchPaid = mppxFetch({
  methods: [tempo({ account }), evm({ account })],
  funders: [tempoDexFunder()],
  policy: {
    maxPayment: [
      { network: `eip155:${tempoChain.id}`, asset: pathusd.addresses[tempoChain.id], amount: 1_000_000n },
      { network: `eip155:${base.id}`, asset: usdc.addresses[base.id], amount: 1_000_000n },
    ],
  },
})
```

<details>
<summary>Already using Coinbase's <code>@x402/fetch</code>?</summary>
<br>

Wrap your configured client instead. Its registered schemes and hooks stay active:

```sh
npm i machine-fetch @x402/core @x402/fetch @x402/evm viem
```

```ts
import { x402Fetch } from 'machine-fetch/adapters/x402'

const fetchPaid = x402Fetch(x402, {
  policy: {
    maxPayment: [{ network: `eip155:${base.id}`, asset: usdc.addresses[base.id], amount: 100_000n }],
  },
})
```

</details>

## Walkthrough

### How it fits together

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/architecture-dark.svg">
  <img src="./docs/assets/architecture-light.svg" alt="Your app calls mppxFetch, which pays the API over MPP or x402. mppxFetch checks the policy, which calls funders when needed." width="100%">
</picture>

`mppxFetch` wraps Mppx, which handles MPP and x402. The policy caps every payment before anything is signed, and funders acquire the token when the wallet doesn't hold it.

### Spending limits

The policy rejects any payment above the limit before anything is signed. A `Money` limit covers one currency across tokens; an `AssetAmount` list caps each asset in atomic units and rejects every other asset.

```ts
policy: {
  maxPayment: { amount: '0.25', currency: 'USD' },  // or [{ network, asset, amount }]
  maxSlippageBps: 50,                                // default 100
  deadlineSeconds: 30,                               // default 30
}
```

```sh
node pay.js https://api.example.com/expensive
# → payment.failed  LIMIT_EXCEEDED  0.40 USD > 0.25 USD
```

### Funding

Funders run only when the wallet doesn't hold the requested token. Same-chain funders swap; the cross-chain funder bridges through a route and records progress in an operation store.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/funding-dark.svg">
  <img src="./docs/assets/funding-light.svg" alt="Funders: tempoDexFunder and evmFunder swap on the same chain; crossChainFunder bridges through relayProtocolRoute or privyCrossChainRoute and records progress in an operation store." width="100%">
</picture>

| Interface | Use |
| --- | --- |
| [`tempoDexFunder`](./docs/API.md#tempodexfunderoptions) | Atomic Tempo swaps via the Stablecoin DEX (Mppx) |
| [`evmFunder`](./docs/API.md#evmfunderoptions) | Swap ERC-20 tokens before payment through trusted routes |
| [`crossChainFunder`](./docs/API.md#crosschainfunderoptions) | Acquire the payment token on another chain |
| [`relayProtocolRoute`](./docs/API.md#relayprotocolrouteoptions) | Cross-chain route through Relay Protocol |
| [`privyEvmRoute` / `privyCrossChainRoute`](./docs/API.md#machine-fetchroutesprivy) | Fund through Privy wallet actions |

### Cross-chain funding

```ts
import { crossChainFunder } from 'machine-fetch/funders/cross-chain'
import { baseUsdcAccount, tempoOusdAccount } from 'machine-fetch/presets'
import { relayProtocolRoute } from 'machine-fetch/routes/relay-protocol'
import { fileStore } from 'machine-fetch/stores/file'

crossChainFunder({
  from: tempoOusdAccount(tempoAccount.address),
  to: baseUsdcAccount(baseAccount.address),
  routes: [relayProtocolRoute({ guarantees, submit, status })],
  operations: fileStore('./private/operations'),
  balance: readDestinationBalance,
})
```

### Crash recovery

Every paid request runs under an operation ID. Persist it first; a retry under the same ID resumes funding instead of paying again.

```ts
const operationId = crypto.randomUUID()
await orders.save({ orderId, operationId })

const response = await fetchPaid.withOperation(operationId)('https://api.example.com/order', {
  method: 'POST',
  body,
})
```

```sh
node retry.js
# → operation 7f3c… found in store, reconciling
# → 200 OK  (funded once)
```

### Typed errors

Every failure has its own class, in the style of viem and Mppx. Each carries a stable `code`, a one-line `shortMessage`, a `hint` with the next step, and `walk()` to search its `cause` chain. Funders must raise `FundingRecoveryError` whenever funds may have moved, so every other error means nothing left the wallet.

| Class | Code | Funds | Next step |
| --- | --- | --- | --- |
| `LimitExceededError` | `LIMIT_EXCEEDED` | untouched | Raise `maxPayment`, or skip the request |
| `InvalidPaymentError` | `INVALID_PAYMENT` | untouched | The server sent a challenge that cannot be evaluated |
| `NoRouteError` | `NO_ROUTE` | untouched | Add a funder or route for the payment token |
| `InsufficientFundsError` | `INSUFFICIENT_FUNDS` | untouched | Top up one of the funder's input tokens |
| `FundingError` | `FUNDING_FAILED` | untouched | Retry under the same operation ID |
| `FundingRecoveryError` | `RECOVERY_REQUIRED` | may have moved | Reconcile `error.operationId` before retrying |
| `OperationStoreError` | `STORE_FAILED` | unknown | Fix the store, then retry under the same operation ID |
| `InvalidConfigurationError` | `INVALID_CONFIGURATION` | untouched | Fix the options or API usage |
| `DisposedError` | `DISPOSED` | untouched | Create a new client |

`LimitExceededError` and `InvalidPaymentError` share the `PaymentPolicyError` base; the funding errors share `FundingError`.

```ts
import { FundingRecoveryError, LimitExceededError } from 'machine-fetch'

try {
  await fetchPaid.withOperation(operationId)(url)
} catch (error) {
  if (error instanceof FundingRecoveryError) await reconcile(error.operationId)
  else if (error instanceof LimitExceededError) skip(error.shortMessage)
  else throw error
}
```

```sh
node pay.js https://api.example.com/expensive
# → LimitExceededError: Payment exceeds maxPayment
# →
# → Hint: Raise `maxPayment`, or skip the request.
# → Docs: https://github.com/tempoxyz/machine-fetch#typed-errors
```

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
holds guides, and [`SECURITY.md`](./SECURITY.md) describes the trust model. `docs/API.md` is
generated from TSDoc with `pnpm docs:api`, and the README images with `pnpm docs:diagrams`;
`pnpm check:docs` fails when either is stale.

Shared contracts live in `src/interfaces/`; implementations live in `src/core/`,
`src/adapters/`, `src/funders/`, and `src/routes/`. Package subpaths mirror these directories; chain-neutral types are exported from `machine-fetch/interfaces`, and EVM/cross-chain types from `machine-fetch/interfaces/evm`.
See the [opt-in mainnet verification guide](https://github.com/tempoxyz/machine-fetch/blob/main/scripts/verify/README.md) for the resumable
matrix runner, wallet registry, and spending cap.

## License

[MIT](./LICENSE)
