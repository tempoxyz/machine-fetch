# Client integrations

Create one paid Fetch wrapper per configured client. Pass it anywhere a client accepts
`typeof globalThis.fetch`; free endpoints retain ordinary Fetch behavior. The examples below
assume your application has already configured its signer and trusted payment client.

## Existing x402 client and custom transport

```ts
import { x402Fetch } from 'machine-fetch/adapters/x402'

const fetchPaid = x402Fetch(x402, {
  fetch: instrumentedFetch,
  policy: { maxPayment: 100_000n },
})

try {
  const response = await fetchPaid('https://api.example.com/data')
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = await response.json()
} finally {
  fetchPaid.dispose()
}
```

`instrumentedFetch` is your Fetch-compatible transport. Omit `fetch` to use global Fetch.
The ceiling is in the selected asset's atomic units; it is not a universal dollar limit.
For a long-lived service, dispose during shutdown after pending requests finish. One active
wrapper is allowed per x402 client. Never reuse a disposed wrapper.

[Typed factory](https://github.com/tempoxyz/machine-fetch/blob/main/examples/client-transport.ts).

## Tempo Mppx with one slippage policy

```ts
import { mppxFetch } from 'machine-fetch/adapters/mppx'
import { tempoDex } from 'machine-fetch/funders/tempo'
import { tempo } from 'mppx/client'

const fetchPaid = mppxFetch({
  methods: [tempo({ account })],
  funders: [tempoDex({ inputs: [ousd] })],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  },
})

const response = await fetchPaid('https://api.example.com/data')
```

`inputs` puts OUSD ahead of Mppx's pathUSD and USDC fallbacks. The funder resolves trusted USD metadata for eligible
Tempo tokens and supplies policy-derived swap context. Mppx handles the atomic swap and payment.
A display-value ceiling fails closed when the selected payment lacks currency or decimal metadata.

For an existing Mppx client, use `machineFetch({ client: fromMppx(client, options), policy })`.
Re-supply create-time settings in `options`; original event listeners are not transferred.

[Complete signer setup](https://github.com/tempoxyz/machine-fetch/blob/main/examples/tempo-autoswap.ts).

## Privy-managed funding

`machine-fetch/routes/privy` connects Privy server wallets to same-chain EVM funding and resumable
cross-chain funding. Create the payment signer with Privy's `createViemAccount`; machine-fetch does
not handle or copy its authorization material.

```ts
import { createViemAccount } from '@privy-io/node/viem'
import { evmFund } from 'machine-fetch/funders/evm'
import { privySwap } from 'machine-fetch/routes/privy'

const account = createViemAccount(privy, { walletId: wallet.id, address: wallet.address })
const funding = evmFund({
  outputs: [requestedToken],
  inputs: [ousd],
  routes: [
    privySwap({
      client: privy,
      wallet,
      operationId: () => stableFundingOperationId,
    }),
  ],
  client: () => viemClient,
  account: account.address,
})
```

Privy execution is explicitly `provider-managed`: quotes are estimates, and Privy applies
`maxSlippageBps` to a fresh exact-output execution rather than accepting machine-fetch's
`maxAmountIn`. The funder verifies the acquired balance and reports both `quotedAmountIn` and
actual `amountIn`. A `maxFundingSpend` policy rejects this mode because it cannot provide a hard
pre-execution input or fee ceiling.

`operationId` must return the same non-empty operation ID when retrying one acquisition and a new ID for a
later acquisition. Privy uses it as the idempotency key, preventing a retry after ambiguous status
polling from submitting another swap.

Use `privyRoute({ client, wallet })` inside `crossChainFund` for cross-chain routes. Configure a durable
operation store and stable ID as for other resumable routes; the Privy wallet-action ID is persisted
and polled before the destination balance is verified.

## Cross-chain funding

```ts
import { baseUsdc, tempoOusd } from 'machine-fetch/presets'
import { crossChainFund } from 'machine-fetch/funders/cross-chain'
import { relayProtocol } from 'machine-fetch/routes/relay-protocol'
import { x402Fetch } from 'machine-fetch/adapters/x402'

const fetchPaid = x402Fetch(x402, {
  funders: [crossChainFund({
    from: tempoOusd(tempoAccount.address),
    to: baseUsdc(baseAccount.address),
    routes: [relayProtocol({ guarantees: validateBounds, submit: signAndSubmit, status: checkStatus })],
    operations: durableStore,
    operationId: () => persistedPaymentAttemptId,
    balance: readDestinationBalance,
  })],
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxSlippageBps: 50,
  },
})
```

The application validates executable bounds, signs trusted provider steps, and reconciles status.
Use a unique persisted ID per purchase and reuse it only for recovery. `readDestinationBalance` independently reads atomic USDC balance on Base. The
x402 payer must match `baseAccount`. Funding orchestration, shortfall calculations, quote selection,
deadlines, and post-balance verification are provided by `crossChainFund`.

Factories for [x402](https://github.com/tempoxyz/machine-fetch/blob/main/examples/cross-chain-x402.ts), [Mppx](https://github.com/tempoxyz/machine-fetch/blob/main/examples/cross-chain-mppx.ts), and
[Mppx CLI config](https://github.com/tempoxyz/machine-fetch/blob/main/examples/mppx-cross-chain.config.ts) accept these dependencies as arguments.
The CLI factory's result should be the default export of your config file; it requires an upstream
Mppx CLI version supporting extensions, beyond the installed direct-client baseline of 0.12.0.

## Inspect a payment before funding

`machineFetch` composes two exported steps. Call them directly to authorize a decision before any
funds move:

```ts
import { fundPayment, planPayment } from 'machine-fetch'

const paymentPlan = await planPayment(requirement, { policy: { maxPayment: 100_000n }, funders })
if (paymentPlan.funder) console.log(paymentPlan.funder.name)
const preparation = await fundPayment(paymentPlan)
```

`planPayment` resolves metadata and enforces policy without side effects. `fundPayment` runs at
most one selected funder; a plan without a funder performs no funding work.

## Typed failures

```ts
import { PaymentPolicyError } from 'machine-fetch'
import { CrossChainRecoveryError } from 'machine-fetch/funders/cross-chain'

try {
  await fetchPaid('https://api.example.com/data')
} catch (error) {
  if (error instanceof CrossChainRecoveryError) {
    await reconcileOperation(error.operationId)
  } else if (error instanceof PaymentPolicyError) {
    // Surface the rejected payment to the application without retrying it.
    throw error
  } else {
    throw error
  }
}
```

`reconcileOperation` is application-owned durable reconciliation. Do not submit another funding
operation merely because a request failed: a timed-out relay may already have moved funds.
Both adapters preserve typed preparation errors. Error messages and event metadata may contain
upstream data; keep credentials and unbounded upstream errors out of logs.
