# Client integrations

Create one paid Fetch wrapper per configured client. Pass it anywhere a client accepts
`typeof globalThis.fetch`; free endpoints retain ordinary Fetch behavior. The examples below
assume your application has already configured its signer and trusted payment client.

## Existing x402 client and custom transport

```ts
import { X402Fetch } from 'machine-fetch/x402'

const baseUsdc = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

const fetchPaid = X402Fetch.from(x402, {
  fetch: instrumentedFetch,
  maxPayment: [{ network: 'eip155:8453', asset: baseUsdc, amount: 100_000n }],
})

try {
  const response = await fetchPaid('https://api.example.com/data')
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = await response.json()
} finally {
  fetchPaid.dispose()
}
```

`instrumentedFetch` is your Fetch-compatible transport. Omit `fetch` to use global Fetch. The
ceiling allows at most 0.10 Base USDC per payment and rejects payments in any other asset. A
currency ceiling such as `{ amount: '0.10', currency: 'USD' }` applies only when a funder vouches
for the payment's currency and decimals from configured token metadata, so use per-asset ceilings
for direct payments.

One active wrapper is allowed per x402 client. For a long-lived service, dispose during shutdown
after pending requests finish; afterwards the wrapper rejects every call with `MachineFetch.DisposedError`, and
the x402 client can be wrapped again. While wrapped, create x402 payments only through the wrapper.

[Typed factory](https://github.com/tempoxyz/machine-fetch/blob/main/examples/client-transport.ts).

## Tempo Mppx with one slippage policy

```ts
import { MachineFetch } from 'machine-fetch'
import { tempo } from 'mppx/client'
import { ousd } from 'viem/tokens'

const fetchPaid = MachineFetch.create({
  methods: [tempo.charge({ account })],
  autoSwap: { tokens: [ousd] },
  maxPayment: { amount: '0.25', currency: 'USD' },
  maxSlippageBps: 50,
})

const response = await fetchPaid('https://api.example.com/data')
```

Tempo charges in pathUSD or USDC swap atomically with the payment, with no configuration. `tokens`
tries OUSD before Mppx's default inputs (pathUSD, USDC, and OUSD). It sets priority and is not an
allowlist. It also makes OUSD a trusted payment token. Only inputs with the payment token's decimals
are offered, so a swap never spends more than the missing amount plus `maxSlippageBps` at parity,
whatever the DEX quotes. Machine-fetch supplies the slippage and inputs to Mppx immediately before
signing, so set them here and not on the `tempo` method. The currency ceiling works because the
built-in funder vouches for these tokens' currency and decimals; a Tempo payment in another token is
rejected rather than compared using challenge metadata. Sessions and subscriptions are rejected by
policy. `autoSwap: false` never swaps, and a policy with `maxFundingSpend` needs it.

When an access key signs, its spending limit pays for both the swap's `approve` of the DEX and the
DEX's pull of the input, so it needs twice the input. Pass `spendLimit` with the key's remaining
limit, and inputs it cannot cover are never offered:

```ts
autoSwap: {
  tokens: [ousd],
  spendLimit: ({ token }) =>
    Actions.accessKey
      .getRemainingLimit(client, { account: account.address, accessKey: account, token })
      .then(({ remaining }) => remaining),
},
```

Fees the key pays in the same token count against that limit too, so leave headroom.

Add `balance` to offer only inputs the wallet holds enough of, and to refuse a payment none of them
can fund before anything is signed. `defer` leaves a payment to another settlement, such as a
machine token Mppx pays first:

```ts
autoSwap: {
  tokens: [ousd],
  spendLimit,
  balance: ({ token }) =>
    Actions.token.getBalance(client, { token, account: account.address }).then(({ amount }) => amount),
  defer: (requirement) => machineTokenCovers(requirement),
},
```

The refusal is a `Funder.NoRouteError` whose cause says why each input was skipped:
`Funder.cheapestRefusal(error, Funder.SourceBalanceError)` names the top-up needed, and a
`Funder.FundingLimitError` with `setting: 'spendLimit'` names the key limit to raise.
[Access key example](https://github.com/tempoxyz/machine-fetch/blob/main/examples/swap-with-key-limit/client.ts).

For a local or custom Tempo chain, declare its tokens with Viem's `defineToken`, giving each a
`currency`. For an existing Mppx client, use
`MachineFetch.from(MppxFetch.client(client, options), { funders, maxPayment })`, which keeps auto-swap.
Create that client with `Mppx.create({ methods, polyfill: false })`: a polyfilled
`globalThis.fetch` would pay without policy, so `MppxFetch.client` rejects it. Re-supply
create-time settings in `options`; `maxPaymentRetries` defaults to 1, and original event
listeners are not transferred.

[Complete signer setup](https://github.com/tempoxyz/machine-fetch/blob/main/examples/tempo-autoswap.ts).

## Recover funding after a crash

Every paid request runs under an operation ID. Funders key durable or provider-side work on it, so a
retry under the same ID resumes that work instead of funding again. To survive a crash, choose and
persist the ID before the request:

```ts
const operationId = crypto.randomUUID()
await orders.save({ orderId, operationId })

const response = await fetchPaid('https://api.example.com/order', {
  method: 'POST',
  body,
  operationId,
})
```

`operationId` is never sent to the paid server. After a restart, send the same request with
`{ operationId: saved.operationId }`. Funding never runs twice under one ID, but whether the server
charges a retried request again is up to the server. Within one wrapper, a second payment under an
ID that already passed preparation, such as after the server rejected a credential, needs
`allowRepay: true`.
Cross-chain funding reconciles the saved operation before quoting, and Privy reuses the earlier
wallet action. Use a new operation ID for each new payment; cross-chain funding rejects an operation ID
that already funded a different payment.

## Privy-managed funding

`machine-fetch/privy` connects Privy server wallets to same-chain EVM funding and resumable
cross-chain funding. Create the payment signer with Privy's `createViemAccount`; machine-fetch does
not handle or copy its authorization material.

```ts
import { createViemAccount } from '@privy-io/node/viem'
import { EvmFunder } from 'machine-fetch/evm'
import { PrivyRoute } from 'machine-fetch/privy'
import { usdc } from 'viem/tokens'

const account = createViemAccount(privy, { walletId: wallet.id, address: wallet.address })
const funding = EvmFunder.create({
  outputs: [usdc],
  inputs: [baseUsdt],
  routes: [PrivyRoute.evm({ client: privy, wallet })],
  client: () => viemClient,
  account: account.address,
})
```

Privy execution is explicitly `provider-managed`: quotes are estimates, and Privy applies
`maxSlippageBps` to a fresh exact-output execution rather than accepting machine-fetch's
`maxAmountIn`. The funder verifies the acquired balance and reports both the quoted and actual
input. A `maxFundingSpend` policy rejects this mode because it cannot provide a hard
pre-execution input or fee ceiling.

The request's operation ID is Privy's idempotency key. If a swap may have started but did not
complete, the request fails with `Funder.FundingRecoveryError`; its `reference` is the Privy wallet-action
ID when known. Retry with the same operation ID to reconcile it, or inspect the action in Privy.

`baseUsdt` stands for any Viem token definition the wallet may spend.
[Typed example](https://github.com/tempoxyz/machine-fetch/blob/main/examples/privy.ts).

Use `PrivyRoute.crossChain({ client, wallet })` inside `CrossChainFunder.create` for cross-chain routes. Configure a
durable operation store as for other resumable routes; the Privy wallet-action ID is persisted and
polled before the destination balance is verified.

## Cross-chain funding

```ts
import { CrossChainFunder } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { RelayProtocolRoute } from 'machine-fetch/relay'
import { X402Fetch } from 'machine-fetch/x402'
import { createClient, http } from 'viem'
import { base, tempo } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'

const tempoClient = createClient({ account, chain: tempo, transport: http() })
const baseClient = createClient({ chain: base, transport: http() })
const destination = Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account.address })
const fetchPaid = X402Fetch.from(x402, {
  payer: account.address,
  funders: [
    CrossChainFunder.create({
      from: Evm.tokenAccount({ token: ousd, chainId: tempo.id, owner: account.address }),
      to: destination,
      routes: [
        RelayProtocolRoute.create({ clients: { [tempo.id]: tempoClient, [base.id]: baseClient } }),
      ],
      operations: durableStore,
    }),
  ],
  maxPayment: [{ network: destination.network, asset: destination.asset, amount: 250_000n }],
  maxSlippageBps: 50,
})
```

The route rebuilds each Relay step locally and checks it against a recomputed Relay order, caps the
gas it may spend, signs with `tempoClient`, and polls Relay until `baseClient` sees the delivery.

To bridge USDC.e through Stargate as well, add its route; the funder executes whichever quote costs
less in the source token:

```ts
import { StargateRoute } from 'machine-fetch/stargate'
import { usdce } from 'viem/tokens'

CrossChainFunder.create({
  from: Evm.tokenAccount({ token: usdce, chainId: tempo.id, owner: account.address }),
  to: destination,
  routes: [
    RelayProtocolRoute.create({ clients, balance: true }),
    StargateRoute.create({ ...StargateRoute.tempoUsdce, clients, balance: true }),
  ],
  operations: durableStore,
})
```

The Stargate route sizes the send so the receipt covers the exact output, pays LayerZero's fee in
USDC.e through LZEndpointDollar, sends all five calls in one Tempo transaction that expires with the
quote, saves its hash before broadcasting, and tracks delivery on LayerZero Scan. With
`balance: true`, either route refuses a quote the Tempo account cannot cover before signing, with a
`Funder.SourceBalanceError`.
The funder then reads the Base USDC balance through `baseClient`. `payer` is the address the x402
client signs with; the funder rejects a payment before any funds move when it is not the
destination's `owner`. Each request's operation ID is also its cross-chain operation ID; pass a
persisted `operationId` in the request init to make funding resumable after a crash, and reconcile leftovers after a restart with `recover(operation.id)` for each operation in
`durableStore.list()`. Funding orchestration, shortfall calculations, quote selection, deadlines,
and post-balance verification are provided by `CrossChainFunder.create`.

With `maxFundingSpend`, cap the source token and the gas asset: OUSD on Tempo, where fees are paid
in the source token unless the chain sets a fee token, or native gas at the zero address elsewhere.

To sign with something other than a Viem account, such as a custody API, pass `submit`; the route
keeps verifying quotes and bounding gas with read-only clients, and `submit` must stay within the
`limits` it receives ([example](https://github.com/tempoxyz/machine-fetch/blob/main/examples/relay-protocol.ts)).
`guarantees` and `status` replace the other defaults the same way.

Factories for [x402](https://github.com/tempoxyz/machine-fetch/blob/main/examples/cross-chain-x402.ts), [Mppx](https://github.com/tempoxyz/machine-fetch/blob/main/examples/cross-chain-mppx.ts), and
[Mppx CLI config](https://github.com/tempoxyz/machine-fetch/blob/main/examples/mppx-cross-chain.config.ts) accept these dependencies as arguments.
The CLI factory's result should be the default export of your config file; Mppx 0.12 and later
support CLI extensions. The Mppx CLI does not pass an operation ID to extensions, so each CLI
payment funds under a random ID and cannot be resumed after a crash; hosts that need recovery
[drive Mppx themselves](#drive-an-mppx-client-yourself) and pass `operationId` to
`MppxFetch.createCredential`.

## Drive an Mppx client yourself

A host that runs Mppx's challenge loop itself, such as an agent runtime, signs through
`MppxFetch.createCredential`. Mppx selects the challenge, the extension checks policy and funds it,
and only then does Mppx sign:

```ts
import { MppxFetch } from 'machine-fetch/mppx'
import { Mppx, tempo } from 'mppx/client'

const mppx = Mppx.create({ methods: [tempo({ account })], polyfill: false })
const extension = MppxFetch.extension({ maxPayment: { amount: '0.25', currency: 'USD' } })

const challenge = await mppx.rawFetch(url)
if (challenge.status === 402) {
  const credential = await MppxFetch.createCredential(mppx, challenge, { extension, operationId })
  const response = await mppx.rawFetch(url, { headers: { Authorization: credential } })
}
```

Any policy or funding rejection stops signing, and a credential that answers a different challenge
than the one checked is rejected. Do not call `extension.preparePayment` from Mppx's
`onChallengeReceived` or another event listener: Mppx ignores listener errors, so a policy rejection
there would not stop the payment.

## Inspect a payment before funding

The paid Fetch function composes two exported steps. Call them directly to authorize a decision before any
funds move:

```ts
import { Payment } from 'machine-fetch'

const paymentPlan = await Payment.plan(requirement, { maxPayment, funders })
if (paymentPlan.funder) console.log(paymentPlan.funder.name)
const preparation = await Payment.fund(paymentPlan, { operationId, signal })
```

`Payment.plan` resolves metadata and enforces policy without side effects. `Payment.fund` runs at most
one selected funder; a plan without a funder performs no funding work. Pass the plan through
unchanged: copies and hand-built plans are rejected.

## Custom funders

A funder that never returns credential context is a plain `Funder.Funder` and works with every client:

```ts
import type { Funder } from 'machine-fetch'

const treasury: Funder.Funder = {
  name: 'treasury',
  async prepare(requirement, { operationId, signal }) {
    await topUp(requirement, { idempotencyKey: operationId, signal })
    return undefined
  },
}
```

To make a currency `maxPayment` apply, `resolve` returns a `Funder.Resolution` that vouches only
for fields taken from your own token configuration, never from the challenge:

```ts
resolve(requirement) {
  const token = tokens.find(({ asset }) => asset === requirement.asset)
  if (!token || requirement.intent !== 'charge') return undefined
  return {
    requirement: { ...requirement, currency: token.currency, decimals: token.decimals },
    trusted: ['currency', 'decimals'],
  }
},
```

A bare requirement vouches for nothing, so a currency `maxPayment` rejects the payment.

A funder that returns credential context declares its type, such as `Funder.Funder<{ mode: 'push' }>`, and
then works only with clients that accept that context. Use the operation ID as the idempotency key for
external work, honor the signal before each submission, and throw `Funder.FundingRecoveryError` with the
operation ID when funds may have moved. A funder that sets `enforcesFundingSpend: true` must enforce
every `maxFundingSpend` ceiling.
[Typed example](https://github.com/tempoxyz/machine-fetch/blob/main/examples/custom-funder.ts).

## Typed failures

```ts
import { Funder, Policy } from 'machine-fetch'

try {
  await fetchPaid('https://api.example.com/data', { operationId })
} catch (error) {
  if (error instanceof Funder.FundingRecoveryError) {
    await reconcileOperation(error.operationId, error.reference)
  } else if (error instanceof Policy.LimitExceededError) {
    // Surface the rejected payment to the application without retrying it.
    console.warn(error.shortMessage)
    throw error
  } else {
    throw error
  }
}
```

`reconcileOperation` is application-owned reconciliation, such as `funding.recover(operationId)`
for cross-chain funding or a retry under the same operation ID. Do not fund again under a new operation ID
merely because a request failed: a timed-out relay may already have moved funds. Branch with
`instanceof` or on `name` rather than messages; [Errors](../SPEC.md#errors) lists every one. Each error
carries a one-line `shortMessage`, a `hint` with the next step, and `walk()` to find a cause in its
chain; type a caught error as `Errors.ErrorType` to narrow it by `name`. Both adapters preserve typed
preparation errors. Error messages and callback data may contain upstream data; keep credentials
and unbounded upstream errors out of logs.
