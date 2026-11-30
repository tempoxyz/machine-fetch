# Client integrations

Create one paid Fetch wrapper per configured x402 client with `MachineFetch.create` and
`X402Fetch.client`. Pass it anywhere a client accepts `typeof globalThis.fetch`; free endpoints
retain ordinary Fetch behavior. mppx clients enforce their own limits and pay through `mppx.fetch`;
add machine-fetch funders to them with [`MppxFunder.from`](#fund-mppx-payments). The examples below
assume your application has already configured its signer and trusted payment client.

## Existing x402 client and custom transport

```ts
import { MachineFetch } from 'machine-fetch'
import { Evm } from 'machine-fetch/evm'
import { X402Fetch } from 'machine-fetch/x402'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

const fetchPaid = MachineFetch.create({
  client: X402Fetch.client(x402, { fetch: instrumentedFetch }),
  maxPayment: { value: '0.10', currency: 'USD' },
  tokens: [Evm.token({ token: usdc, chainId: base.id })],
})

try {
  const response = await fetchPaid('https://api.example.com/data')
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const data = await response.json()
} finally {
  fetchPaid.dispose()
}
```

`instrumentedFetch` is your Fetch-compatible transport. Omit `fetch` to use global Fetch; an mppx
payment wrapper is rejected as the transport. The ceiling allows at most $0.10 per payment. A
currency ceiling applies only to payments whose currency and decimals a matching funder or a
configured token vouches for, never the server's claims: `Evm.token({ token: usdc, chainId: base.id })`
makes Base USDC count as USD with 6 decimals, and a payment in any other asset is rejected. A
`tokens` entry is plain data, `{ network, asset, currency, decimals }`, so a non-EVM asset is listed
the same way. Without `tokens`, cap each asset instead, such as
`[Evm.amount({ token: usdc, chainId: base.id, value: '0.10' })]`.

One active wrapper is allowed per x402 client. For a long-lived service, dispose during shutdown
after pending requests finish; afterwards the wrapper rejects every call with `MachineFetch.DisposedError`, and
the x402 client can be wrapped again. While wrapped, create x402 payments only through the wrapper.

[Typed factory](https://github.com/tempoxyz/machine-fetch/blob/main/examples/client-transport.ts).

## Fund mppx payments

mppx owns the paid request: its `maxPayment`, `authorize`, and `tokens` options, its receipts, and
Tempo swaps. `MppxFunder.from` turns machine-fetch funders into one entry of its `funders` option:

```ts
import { MppxFunder } from 'machine-fetch/mppx'
import { Budget, Mppx, tempo } from 'mppx/client'

const mppx = Mppx.create({
  methods: [tempo.charge({ account })],
  maxPayment: { value: '0.25', currency: 'USD' },
  authorize: Budget.create({ total: { value: '5', currency: 'USD' } }),
  funders: [
    MppxFunder.from({
      funders: [funding],
      payer: account.address,
      maxSlippageBps: 50,
    }),
  ],
  maxPaymentRetries: 1,
  polyfill: false,
})

const response = await mppx.fetch('https://api.example.com/data')
```

mppx checks `maxPayment` and `authorize`, then calls the funder before it signs. The funder plans
the payment against `maxFundingSpend`, `sameCurrencyOnly`, `maxSlippageBps`, and `deadlineMs`, and
runs the first machine-fetch funder whose `resolve` matches; a payment none matches is paid from
the wallet's balance. A rejection stops signing, mppx releases the payment's authorization, and
`mppx.fetch` rejects with the funder's error unchanged.

- mppx pays a new challenge each time a paid retry is answered with another `402`, up to
  `maxPaymentRetries` (default 3) payments per request, and checks `maxPayment` against each
  payment alone. Set `maxPaymentRetries: 1` so one request funds and signs at most one payment.
- A currency limit trusts only the currency and decimals mppx configures itself: its `tokens` and
  Tempo's built-in stablecoins, never the challenge.
- A challenge whose amount or EVM network is not in canonical form rejects with
  `Policy.InvalidPaymentError` before funding or signing, as with `MachineFetch.create`.
- `payer` is the account that signs; funders that deliver to an account reject a payment for
  another one before any funds move.
- `operationId` returns the operation ID for each payment, under which cross-chain funding records
  its work. Return the ID persisted for the request to resume funding after a crash; it defaults
  to a random ID per payment. Return a new ID for each payment: one funder rejects a payment under
  an ID it already funded, or is funding, with `Policy.LimitExceededError` before funding. A payment
  mppx cannot sign because its challenge expired during funding leaves the ID free, so a retry of
  the request under it reconciles the funding instead. mppx tells funders nothing after funding, so
  after a signing failure retry the ID through a new `MppxFunder.from`.
- `zone` takes the `zone` passed to mppx's `tempo.charge`. mppx pays a Tempo charge that accepts
  that Zone from the Zone balance, so the funder skips it rather than top up the Tempo balance. It
  also skips one mppx pays on Tempo after all (a pull-mode signer, or a Zone that cannot settle
  before the challenge expires), which is then paid from the Tempo balance.
- `MppxFunder.from` rejects `maxPayment`, `authorize`, and `tokens`, which belong to `Mppx.create`,
  and the `MachineFetch.create` observers with `Errors.InvalidConfigurationError`.
- mppx refuses sessions and subscriptions whenever spending options are set, so funders see only
  charges.

Tempo swaps are mppx's own: `tempo.charge({ autoSwap })` swaps from pathUSD, USDC.e, or OUSD into
the requested token, atomically with the payment. `tokenIn` lists inputs to try first,
`fallback: false` swaps from them alone, and `slippage` is a percentage: a swap spends at most its
shortfall plus `slippage` at parity. `maxAmountIn` replaces that cap rather than adding to it, so a
swap with it spends up to the DEX quote plus `slippage`, bounded only by `maxAmountIn`. mppx builds the swap while it signs, so machine-fetch's funding policy, including
`maxFundingSpend`, does not govern it, and it refuses swaps while `maxPayment`, `authorize`, or
`funders` is set: cap a swapping client with the method's `maxAmount` instead, and keep funders on a
separate client. Viem's `ousd` lists no Moderato address; on Moderato (chain
`42431`), define it and swap from it alone:

```ts
import { Mppx, tempo } from 'mppx/client'
import { defineToken, ousd } from 'viem/tokens'

const moderatoOusd = defineToken({
  ...ousd,
  addresses: { 42431: '0x20c0000000000000000000006a37DA5C996874BE' }, // OUSD on Moderato
})

const mppx = Mppx.create({
  methods: [
    tempo.charge({
      account,
      autoSwap: { tokenIn: [moderatoOusd], fallback: false },
      currencies: [moderatoOusd],
      maxAmount: '0.25',
    }),
  ],
  maxPaymentRetries: 1,
  polyfill: false,
})
```

When an access key signs, its spending limit pays for both the swap's `approve` of the DEX and the
DEX's pull of the input. Offer the swap in the request's `autoSwap` context only when the key's
remaining limit covers twice the most it can spend (`maxAmount` plus `slippage` at parity), and
pass `autoSwap: false` otherwise; fees the key pays in the same token count against that limit too
([access key example](https://github.com/tempoxyz/machine-fetch/blob/main/examples/swap-with-key-limit/client.ts)).

To key, plan, or quote mppx's payment with machine-fetch, convert it with
`MppxFunder.requirement({ requirement, challenge })`, the form `Payment.plan`, `Payment.quote`,
and `Payment.requirementKey` take.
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
`allowRepay: true`. With mppx, return the persisted ID from `MppxFunder.from`'s `operationId`.
Cross-chain funding reconciles the saved operation before quoting, and Privy reuses the earlier
wallet action. Use a new operation ID for each new payment; cross-chain funding rejects an operation ID
that already funded a different payment ([recover from a mismatch](#recover-from-an-operation-id-mismatch)).

## Privy-managed funding

`PrivyRoute` connects Privy server wallets to same-chain EVM funding and resumable
cross-chain funding. Create the payment signer with Privy's `createViemAccount`; machine-fetch does
not handle or copy its authorization material.

```ts
import { createViemAccount } from '@privy-io/node/viem'
import { PrivyRoute } from 'machine-fetch/cross-chain'
import { EvmFunder } from 'machine-fetch/evm'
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

Privy execution is explicitly `providerManaged`: quotes are estimates, and Privy applies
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
import { MachineFetch } from 'machine-fetch'
import { CrossChainFunder, RelayProtocolRoute } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { X402Fetch } from 'machine-fetch/x402'
import { createClient, http } from 'viem'
import { base, tempo } from 'viem/chains'
import { ousd, usdc } from 'viem/tokens'

const tempoClient = createClient({ account, chain: tempo, transport: http() })
const baseClient = createClient({ chain: base, transport: http() })
const destination = Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account.address })
const fetchPaid = MachineFetch.create({
  client: X402Fetch.client(x402),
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
  maxPayment: { value: '0.25', currency: 'USD' },
  maxSlippageBps: 50,
})
```

The route rebuilds each Relay step locally and checks it against a recomputed Relay order, caps the
gas it may spend, signs with `tempoClient`, and polls Relay until `baseClient` sees the delivery.

To bridge USDC.e through Stargate as well, add its route; the funder executes whichever quote costs
less in the source token:

```ts
import { CrossChainFunder, RelayProtocolRoute, StargateRoute } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { base, tempo } from 'viem/chains'
import { usdc, usdce } from 'viem/tokens'

const destination = Evm.tokenAccount({ token: usdc, chainId: base.id, owner: account.address })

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
`(await durableStore.list()).operations` without `completedAt`. Funding orchestration, shortfall calculations, quote selection, deadlines,
and post-balance verification are provided by `CrossChainFunder.create`.

With `maxFundingSpend`, cap the source token and the gas asset: OUSD on Tempo, where fees are paid
in the source token unless the chain sets a fee token, or native gas at the zero address elsewhere.

To sign with something other than a Viem account, such as a custody API, pass `submit`; the route
keeps verifying quotes and bounding gas with read-only clients, and `submit` must stay within the
`limits` it receives ([example](https://github.com/tempoxyz/machine-fetch/blob/main/examples/relay-protocol.ts)).
`guarantees` and `status` replace the other defaults the same way.

Factories for [x402](https://github.com/tempoxyz/machine-fetch/blob/main/examples/cross-chain-x402.ts) and [mppx](https://github.com/tempoxyz/machine-fetch/blob/main/examples/cross-chain-mppx.ts),
which passes the funder to `MppxFunder.from`, accept these dependencies as arguments.

Pass a list as `from` to fund from several source accounts: the funder quotes every route from each
and funds from the cheapest eligible quote. The funder's `quote` previews them without moving
funds.

### Fund x402 payments with a Tempo access key

Let an access key spend the root account's tokens on Tempo, and pay on Base with a separate payer:

```ts
import { CrossChainFunder, RelayProtocolRoute } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { createClient, http } from 'viem'
import { base, tempo } from 'viem/chains'
import { Actions } from 'viem/tempo'
import { usdc, usdce } from 'viem/tokens'

const tempoClient = createClient({ account: accessKey, chain: tempo, transport: http() })
const baseClient = createClient({ chain: base, transport: http() })

CrossChainFunder.create({
  from: Evm.tokenAccount({ token: usdce, chainId: tempo.id, owner: root.address }),
  to: Evm.tokenAccount({ token: usdc, chainId: base.id, owner: payer.address }),
  routes: [
    RelayProtocolRoute.create({
      clients: { [tempo.id]: tempoClient, [base.id]: baseClient },
      spendLimit: ({ token }) =>
        Actions.accessKey
          .getRemainingLimit(tempoClient, { account: root.address, accessKey, token })
          .then(({ remaining }) => remaining),
    }),
  ],
  operations: durableStore,
})
```

`from.owner` is the root account and the source client signs with the access key. With
`spendLimit`, a quote the key's limit cannot cover, for both the approval and the pull, is refused
before signing. `to.owner` must be the x402 payer, the account that signs on Base. Anything
delivered beyond the payment stays with that payer. Relay refunds go to the root address: always on
Tempo in the source asset, and possibly also on Base in the destination asset, so check both chains
when reconciling a refund. machine-fetch never moves leftovers back. `StargateRoute.create` takes
`spendLimit` the same way.

### Recover from an operation ID mismatch

An operation ID funds one payment. Reusing one for different terms rejects with
`CrossChainFunder.OperationMismatchError` before anything is quoted. Reconcile the saved operation,
then pay under a new ID:

```ts
import { CrossChainFunder } from 'machine-fetch/cross-chain'

try {
  await fetchPaid(url, { operationId })
} catch (error) {
  if (!(error instanceof CrossChainFunder.OperationMismatchError)) throw error
  await funding.recover(error.operation.id)
  await fetchPaid(url, { operationId: crypto.randomUUID() })
}
```

`error.status` is what the saved operation's route reports, or undefined when it could not be read.

### Prune settled operations

Built-in stores keep operations until you prune them. The funder marks an operation completed after
confirming its delivery; delete those settled before a cutoff:

```ts
const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
const pruned = await durableStore.prune({ completedBefore: cutoff })
```

A pruned ID can be claimed again, so never reuse an operation ID, and prune only operations old
enough that no retry or recovery for them can still arrive. `list()` reports unreadable records
under `errors` instead of failing, and `prune` never deletes them.

## Cap total spend with a budget

`Budget.create` returns an `authorize` hook that reserves each payment against one total, so
concurrent requests cannot together exceed it:

```ts
import { Budget, MachineFetch } from 'machine-fetch'
import { X402Fetch } from 'machine-fetch/x402'

const budget = Budget.create({ total: { value: '5', currency: 'USD' } })
const fetchPaid = MachineFetch.create({ client: X402Fetch.client(x402), authorize: budget })

await fetchPaid('https://api.example.com/data')
console.log(budget.spent(), budget.reserved(), budget.remaining())
```

A payment that doesn't fit what remains fails with `Policy.LimitExceededError` before funding. A
currency total counts only payments whose currency and decimals a matching funder or a configured
token (`tokens`) vouches for; otherwise, use an asset total such as
`Evm.amount({ token, chainId, value })`. A payment counts as
spent once its credential may have reached the server, even if the request then fails. For mppx,
pass mppx's own `Budget.create` from `mppx/client` as `Mppx.create`'s `authorize`.

For your own ledger, write the hook yourself. Throw to block a payment; return `commit` and
`release`, and machine-fetch calls exactly one of them:

```ts
import { MachineFetch } from 'machine-fetch'
import { X402Fetch } from 'machine-fetch/x402'

const fetchPaid = MachineFetch.create({
  client: X402Fetch.client(x402),
  authorize: async (plan, { operationId }) => {
    await ledger.hold(operationId, plan.requirement.amount)
    return {
      commit: () => ledger.settle(operationId),
      release: () => ledger.cancel(operationId),
    }
  },
})
```

## Observe completed payments

`onPaymentComplete` fires once per request that sent a credential and got a response, with the
amount, the number of credentials sent, the status, and the decoded receipt.
`MachineFetch.receipt` decodes the same receipt from any response:

```ts
import { MachineFetch } from 'machine-fetch'
import { X402Fetch } from 'machine-fetch/x402'

const fetchPaid = MachineFetch.create({
  client: X402Fetch.client(x402),
  onPaymentComplete: ({ operationId, status, transactionHash }) =>
    payments.record({ operationId, status, transactionHash }),
})

const response = await fetchPaid('https://api.example.com/data')
const receipt = MachineFetch.receipt(response)
```

Receipts are server data. Check the chain before crediting a payment on one. With mppx, read the
receipt with `Spend.readReceipt(response)` from `mppx/client`.

## Inspect a payment before funding

The paid Fetch function composes two exported steps. Call them directly to authorize a decision before any
funds move:

```ts
import { Payment } from 'machine-fetch'

const paymentPlan = await Payment.plan(requirement, { maxPayment, funders })
if (paymentPlan.funder) console.log(paymentPlan.funder.name)
const preparation = await Payment.fund(paymentPlan, { operationId, signal })
```

`Payment.plan` resolves metadata and enforces policy without side effects, and takes `tokens` as
`MachineFetch.create` does. `Payment.fund` runs at most
one selected funder; a plan without a funder performs no funding work. Pass the plan through
unchanged: copies and hand-built plans are rejected.

`Payment.requirementKey({ requirement })` identifies a payment's terms, not a purchase: two
separate purchases at the same price share a key. Use a fresh `operationId` for every new payment,
and the key only to confirm that a retry after a crash is for the same payment as the ID you saved.

For a dry run, `Payment.quote` asks the plan's funder what funding would cost, without claiming an
operation or moving funds:

```ts
import { Payment } from 'machine-fetch'

const paymentPlan = await Payment.plan(requirement, { maxPayment, funders })
const [cheapest] = await Payment.quote(paymentPlan, { signal })
if (cheapest) console.log(cheapest.route, cheapest.maxDebit)
```

Expired quotes and quotes over `maxFundingSpend` are dropped. A quote with an empty `maxDebit`
means the wallet already holds the payment. Funders without `quote` return none.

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

```ts skip-check
resolve(requirement) {
  const token = tokens.find(({ asset }) => asset === requirement.asset)
  if (!token || requirement.intent !== 'charge') return undefined
  return {
    requirement: { ...requirement, currency: token.currency, decimals: token.decimals },
    trusted: ['currency', 'decimals'],
  }
},
```

A bare requirement vouches for nothing, so a currency `maxPayment` rejects the payment. To vouch
for token metadata without funding, pass `tokens` to `MachineFetch.create` instead, such as
`[Evm.token({ token: usdc, chainId: base.id })]`.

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
chain; type a caught error as `Errors.ErrorType` to narrow it by `name`. The x402 adapter and mppx through
`MppxFunder.from` preserve typed preparation errors. Error messages and callback data may contain upstream data; keep credentials
and unbounded upstream errors out of logs.
