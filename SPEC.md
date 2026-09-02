# machine-fetch Account and Relay Specification

Status: proposed target following `machine-fetch@0.2.0`, 2026-09-02.

## 1. Product

`machine-fetch` is a Fetch-compatible payment layer for MPP and x402 clients. It lets applications
apply local spend policy and prepare payment assets without replacing protocol negotiation or
credential construction.

The target API presents one machine payment `account`. That account may hold balances through
wallets on Tempo, Base, Solana, or future networks. When the selected payment asset is unavailable,
the account may use only explicitly configured relays to fund the destination wallet.

## 2. Goals

- One simple facade: `agentFetch({ client, account, policy })`.
- Preserve existing MPPx and official x402 clients.
- Treat several chain wallets as one application-level payment account.
- Prefer an already available destination balance.
- Preserve MPPx's atomic OUSD-to-TIP-20 Tempo swap.
- Use configurable liquidity relays for cross-network funding.
- Permit future OUSD burn/mint or lock/mint through the same relay contract.
- Enforce payment price, funding cost, and end-to-end duration before authorization.
- Recover submitted operations without duplicate source debits or duplicate payments.
- Keep protocol, account, wallet, relay, and persistence dependencies independently optional.

## 3. Non-goals

- Client-operated bridges or self-bridging.
- Discovering relays from payment challenges or remote server metadata.
- Reimplementing MPP or x402 negotiation, signing, settlement, or receipts.
- Making Base, Solana, and Tempo balances atomically fungible without relay risk.
- Hiding ambiguous on-chain outcomes behind automatic retries.
- Supporting arbitrary currencies without trusted local metadata and pricing.
- Making a relay credential appear to come from the client's wallet.

## 4. Terminology

| Term | Meaning |
| --- | --- |
| Payment client | MPPx, official x402, or another client that negotiates and creates credentials. |
| Payment account | One application account backed by one or more chain wallets and configured relays. |
| Wallet | A chain-specific address, signer, asset registry, balance reader, and debit authorizer. |
| Requirement | The normalized payment selected by the payment client. |
| Relay | Client-configured liquidity service that funds an exact destination objective. |
| Funding operation | Durable attempt to make a requirement's asset available at the destination wallet. |
| Settlement reserve | Time withheld from funding so credential creation and settlement can still complete. |

## 5. Existing public contract

`machine-fetch@0.2.0` exposes:

```ts
machineFetch({ payment, sources, policy, onEvent })
mppxFetch({ methods, sources, policy, onEvent, ...mppxOptions })
x402Fetch(x402Client, { sources, policy, onEvent })
```

The current low-level source contract is:

```ts
type PaymentSource = {
  name: string
  resolve?(requirement: PaymentRequirement):
    | PaymentRequirement
    | undefined
    | Promise<PaymentRequirement | undefined>
  prepare(requirement: PaymentRequirement, context: PaymentSourceContext):
    | PaymentPreparation
    | undefined
    | Promise<PaymentPreparation | undefined>
}
```

Sources are ordered, run after challenge selection, and stop at the first supported source. The
included EVM source supports trusted exact-output same-chain acquisition. Tempo atomic swaps remain
inside MPPx.

## 6. Target public interface

### `agentFetch`

```ts
type AgentFetchOptions = {
  client: PaymentClient
  account?: PaymentAccount
  policy?: AgentPaymentPolicy
  onEvent?(event: AgentFetchEvent): void | Promise<void>
}

declare function agentFetch(options: AgentFetchOptions): MachineFetch
```

`agentFetch` is an additive facade over the existing low-level core. `client` is the existing
`PaymentClient` abstraction returned by adapters such as `fromMppx` and `fromX402`. Omitting
`account` allows payment clients whose registered signer already has the requested balance.

```ts
const account = createAccount({
  wallets: [
    tempoWallet({ account: tempoAccount, assets: [ousd] }),
    evmWallet({ chain: base, account: baseAccount, assets: [baseUsdc] }),
    solanaWallet({ signer: solanaSigner, assets: [solanaUsdc] }),
  ],
  relays: [ousdRelay],
  store,
})

const fetchPaid = agentFetch({
  client: fromMppx(mppx),
  account,
  policy: {
    maxPayment: { amount: '0.25', currency: 'USD' },
    maxFundingCost: { amount: '0.01', currency: 'USD' },
    maxDurationMs: 2_500,
  },
})
```

Convenience integrations may accept the same key:

```ts
mppxFetch({ methods, account, policy })
x402Fetch(x402, { account, policy })
```

Existing `sources` remain available only on the lower-level APIs. `account` and `sources` must not
be accepted together.

### `PaymentAccount`

```ts
type PaymentAccount = {
  readonly name: string

  resolve?(requirement: PaymentRequirement):
    | PaymentRequirement
    | undefined
    | Promise<PaymentRequirement | undefined>

  prepare(
    requirement: PaymentRequirement,
    context: AccountContext,
  ): PaymentPreparation | undefined | Promise<PaymentPreparation | undefined>
}
```

`resolve` performs no financial action. It returns trusted canonical metadata or `undefined` when
the account cannot support the requirement. Policy runs after `resolve` and before `prepare`.

`prepare` returns only after the destination asset is independently confirmed or already
available. It may return a durable operation in an ambiguous state only by throwing
`FundingPendingError` containing the operation ID and non-sensitive references.

### `AccountContext`

```ts
type AccountContext = {
  operationId: string
  signal: AbortSignal
  deadlineAt: number
  settlementReserveMs: number
  policy: ResolvedAgentPaymentPolicy
}
```

`deadlineAt` is Unix time in milliseconds. Implementations should use a monotonic clock internally
for elapsed-time calculations while retaining the absolute value for persistence and remote calls.

### `createAccount`

```ts
type CreateAccountOptions = {
  wallets: readonly PaymentWallet[]
  relays?: readonly PaymentRelay[]
  store?: OperationStore
}

declare function createAccount(options: CreateAccountOptions): PaymentAccount
```

Wallet order is not a routing preference. The account first checks the selected requirement's
destination wallet, then eligible same-network preparation, then relay quotes. Relay selection is
deterministic according to Section 9.

### `PaymentWallet`

```ts
type PaymentWallet = {
  readonly network: string
  readonly address: string

  resolveAsset(asset: string):
    | AssetMetadata
    | undefined
    | Promise<AssetMetadata | undefined>

  balance(asset: AssetMetadata, context: AccountContext):
    | bigint
    | Promise<bigint>

  authorize(
    debit: RelayDebit,
    context: AccountContext,
  ): RelayAuthorization | Promise<RelayAuthorization>
}
```

Chain-specific wallet factories should normally be used instead of implementing this interface
directly. `authorize` must construct an exact, quote-bound debit from validated fields. It must not
sign opaque transactions or calldata supplied by a relay.

### Asset models

```ts
type AssetMetadata = {
  network: string
  asset: string
  decimals: number
  currency?: string
}

type AssetBalance = AssetMetadata & {
  account: string
  amount: bigint
}
```

Networks use canonical protocol identifiers, preferably CAIP-2. Asset identifiers are interpreted
only within their network. Currency and decimals come from the configured wallet registry, not the
payment challenge.

## 7. Relay interface

### `PaymentRelay`

```ts
type PaymentRelay = {
  readonly name: string

  quote(
    request: RelayRequest,
    context: AccountContext,
  ): readonly RelayQuote[] | Promise<readonly RelayQuote[]>

  execute(
    quote: RelayQuote,
    authorization: RelayAuthorization,
    context: AccountContext,
  ): RelayOperation | Promise<RelayOperation>

  status(
    operation: RelayOperation,
    context: AccountContext,
  ): RelayStatus | Promise<RelayStatus>
}
```

### Request and quote

```ts
type RelayRequest = {
  sources: readonly AssetBalance[]
  destination: {
    network: string
    asset: string
    account: string
    amount: bigint
  }
  deadlineAt: number
}

type RelayQuote = {
  id: string
  relay: string
  source: {
    network: string
    asset: string
    account: string
    amount: bigint
  }
  destination: {
    network: string
    asset: string
    account: string
    amount: bigint
  }
  fee: Money
  expiresAt: number
  estimatedDurationMs: number
  settlement: 'liquidity' | 'burn-mint' | 'lock-mint'
  commitment: string
}
```

The quote must request an exact destination amount. The source amount is a maximum debit inclusive
of provider spread unless fees are represented separately. The signed `commitment` covers every
quote field and the caller's operation ID.

`settlement` describes risk and observability. It does not change account behavior. Initial OUSD
relays use `liquidity`; a future canonical OUSD mechanism may use `burn-mint` or `lock-mint`.

### Debit authorization

```ts
type RelayDebit = {
  quoteId: string
  operationId: string
  relay: string
  network: string
  asset: string
  account: string
  recipient: string
  maxAmount: bigint
  expiresAt: number
  commitment: string
}

type RelayAuthorization = {
  network: string
  account: string
  expiresAt: number
  payload: unknown
}
```

`payload` is created by the configured wallet implementation and treated as sensitive. It is never
logged or exposed through lifecycle events. A wallet must reject any debit whose fields differ from
the validated quote.

### Operation and status

```ts
type RelayOperation = {
  id: string
  relay: string
  quoteId: string
  submittedAt: number
  references: readonly string[]
}

type RelayStatus =
  | { status: 'pending'; operation: RelayOperation }
  | { status: 'destination-confirmed'; operation: RelayOperation; receipt: FundingReceipt }
  | { status: 'complete'; operation: RelayOperation; receipt: FundingReceipt }
  | { status: 'failed'; operation: RelayOperation; retryable: boolean }
  | { status: 'unknown'; operation: RelayOperation }
```

`destination-confirmed` is sufficient for payment credential creation. Source settlement may
finish asynchronously. `complete` means both destination confirmation and source settlement are
known. `unknown` is non-terminal for reconciliation and must never trigger a new debit.

### `defineRelay`

```ts
declare function defineRelay<const relay extends PaymentRelay>(relay: relay): relay
```

The helper freezes the relay definition and preserves its concrete TypeScript type.

## 8. Policy

The target policy extends the current payment policy:

```ts
type AgentPaymentPolicy = PaymentPolicy & {
  maxFundingCost?: Money
  maxDurationMs?: number
  settlementReserveMs?: number
}
```

- `maxPayment` limits the server-requested price.
- `maxFundingCost` limits relay fee and spread independently from the price.
- `maxDurationMs` limits the complete challenge-to-ready interval.
- `settlementReserveMs` protects time for credential construction, request retry, and settlement.
- Existing same-currency and slippage controls continue to apply to local conversions.

Configuring a relay is its allow-list. No separate relay-name, source-network, or destination-network
allow-list is required in core policy. Concrete relay instances declare their supported pairs.

## 9. Selection semantics

The account prepares the requirement selected by the payment client. It does not replace the
client's challenge selector.

Preparation order:

1. Use an already sufficient destination balance.
2. Use supported atomic same-network preparation, including MPPx Tempo auto-swap where applicable.
3. Request quotes concurrently from configured relays.
4. Reject quotes whose commitment, metadata, balance requirement, cost, expiry, or duration fails.
5. Select the lowest total funding cost.
6. Break equal-cost ties by lower conservative duration, then relay configuration order, then quote
   ID.

Applications that want to prefer a payment network before selection must configure the payment
client directly:

- MPPx `orderChallenges` may perform asynchronous account-aware ordering.
- The official x402 selector may use a synchronously refreshed account snapshot.

## 10. Deadline semantics

The effective deadline is the earliest applicable value:

```text
caller request deadline
MPP Challenge expiry
now + x402 maxTimeoutSeconds
now + policy maxDurationMs
relay quote expiry
```

The usable funding window subtracts `settlementReserveMs`. A quote is eligible only when its
conservative duration is less than the remaining usable window.

An abort before relay submission releases the local reservation and produces no debit. An abort or
timeout after submission stops new actions but does not cancel the relay or chain operation. The
account persists the operation and reports `FundingPendingError`.

The account must not create a credential until the destination balance or transaction is confirmed.
For Solana, obtain a fresh blockhash after confirmation. For expiring EVM authorizations, calculate
the validity window after confirmation. For an expired or near-expiry MPP Challenge, obtain a fresh
Challenge before signing.

## 11. Idempotency and recovery

The operation ID is stable for one logical paid request and selected requirement. It incorporates:

- request method and canonical URL;
- request body digest when present;
- caller `Idempotency-Key` when present;
- challenge identity and normalized payment terms.

The same operation ID must be used for relay quote, execution, status, persistence, and retry.

```ts
type OperationStore = {
  get(id: string): Promise<RelayOperation | undefined>
  set(operation: RelayOperation): Promise<void>
}
```

An in-memory store may be provided for tests and short-lived scripts. Production relay accounts
should require a durable store. Stored records must exclude private keys, credentials, and raw
authorization payloads unless encrypted storage is explicitly provided.

On retry:

- no stored operation: quote normally;
- unsubmitted operation: safely resume or replace an expired quote;
- submitted operation: call `status` until terminal or deadline;
- destination confirmed: reuse the destination funds and continue credential creation;
- unknown operation: return the same recoverable error and references.

## 12. Protocol behavior

### MPPx

- MPPx remains responsible for selecting a supported Challenge and creating its Credential.
- Native Tempo auto-swap remains within the MPPx Tempo method.
- `machine-fetch` runs account preparation through the fail-closed `onChallenge` path.
- A future MPPx SVM method is preferred over duplicating x402 SVM signing in this package.
- Challenge expiry and body digest are preserved during any refresh.

### Official x402 client

- Existing EVM and SVM scheme registrations, policies, spend controls, and hooks remain active.
- Relay funding targets the address used by the selected registered scheme.
- Account preparation returns no credential context.
- EVM authorization and Solana transaction construction happen only after funding confirmation.
- A facilitator timeout or pending settlement is reconciled before any new payment attempt.

## 13. Chain behavior

### Tempo

- Prefer an existing requested TIP-20 balance.
- Preserve MPPx's atomic OUSD-to-requested-TIP-20 swap when sufficient OUSD exists on Tempo.
- Use relays only when the needed source balance is on another network or local preparation cannot
  satisfy the requirement.
- Keep fee sponsorship and Tempo transaction construction inside the Tempo client.

### Base and other EVM networks

- Resolve assets from caller-configured Viem token metadata.
- Prefer EIP-3009-style exact authorizations when supported by the payment client.
- Treat Permit2 approval policy as part of the wallet or payment-client boundary.
- Never approve a relay-supplied arbitrary spender or calldata target.

### Solana

- Resolve SPL or Token-2022 mints from caller-configured metadata.
- Obtain a recent blockhash immediately before credential construction.
- Track the last valid block height and reject stale transaction hints.
- Verify destination associated-token-account balance or the confirmed destination transaction.
- Bound fee-payer, compute-budget, program, and address-lookup-table behavior in the x402 scheme.

## 14. OUSD relay evolution

The initial OUSD relay is inventory-backed. It accepts an exact OUSD source authorization and funds
the requested supported destination asset from relay liquidity.

The long-term OUSD mechanism may introduce a canonical message protocol:

1. burn or lock OUSD on the source network;
2. wait for source finality;
3. create a signed or proven attestation;
4. mint or unlock OUSD on the destination network;
5. optionally convert to the requested destination asset.

That implementation remains a `PaymentRelay`. The public account, policy, status, and receipt
contracts do not change. Canonical settlement may have a different duration estimate and trust
classification, but it still produces an exact destination confirmation.

## 15. Failure semantics

- Failure before relay submission: release reservation; a new quote may be attempted.
- Failure after source authorization but before relay acceptance: inspect relay status before retry.
- Destination submission without confirmation: return a recoverable pending error.
- Destination confirmation with source settlement pending: allow payment; relay continues recovery.
- Destination confirmation followed by payment failure: retain funds in the client's destination
  wallet; do not reverse or duplicate funding automatically.
- Unknown facilitator or chain settlement: reconcile by transaction reference or authorization
  nonce before paying again.
- Observer, telemetry, or status-store errors must not convert an unsafe state into success.

`FundingPendingError` extends `FundingError` with `operationId` and bounded public references. It
means execution may have occurred and the caller should retry the same logical request or explicitly
inspect account status. It never means a fresh debit is safe.

## 16. Security

- Treat payment challenges, quotes, relay responses, RPC responses, and receipts as untrusted input.
- Verify relay quote signatures against statically configured relay identities.
- Bind source authorizations to one quote, operation, relay recipient, maximum amount, and expiry.
- Reserve source balances atomically before authorization.
- Enforce payment and funding ceilings using trusted currency metadata.
- Verify the exact destination network, asset, account, and amount independently.
- Never sign relay-provided opaque transactions, arbitrary calldata, approvals, or program calls.
- Never log authorization payloads, payment credentials, signatures, keys, balances, or unbounded
  remote errors.
- Apply per-account and per-relay rolling spend and concurrency limits in production.
- Use narrowly scoped Tempo access keys, bounded EVM allowances, and constrained Solana delegates.

## 17. Events

The target event set is additive:

```ts
type AgentFetchEvent =
  | MachineFetchEvent
  | { type: 'funding.quoted'; operationId: string; relay: string }
  | { type: 'funding.submitted'; operationId: string; relay: string }
  | { type: 'funding.pending'; operationId: string; relay: string }
  | { type: 'funding.recovered'; operationId: string; relay: string }
```

Events expose low-cardinality lifecycle data and stable references only. They omit balances, quote
commitments, authorizations, credentials, and raw remote failures.

## 18. Acceptance criteria

- `agentFetch({ client, account, policy })` type-checks without chain packages in core.
- Existing `machineFetch`, `mppxFetch`, `x402Fetch`, `fromMppx`, and `fromX402` behavior remains
  compatible.
- `account` and `sources` cannot be configured together.
- Already-funded Tempo, Base, and Solana requirements perform no relay call.
- An OUSD-funded Tempo payment continues to use atomic MPPx auto-swap.
- Relay funding works from each configured source network to each supported destination network.
- Unconfigured relays and quote-provided execution targets are rejected.
- Expired, overpriced, underfunded, incorrectly signed, or too-slow quotes fail before authorization.
- Concurrent requests cannot reserve the same source balance twice.
- Abort before submission causes no source debit.
- Timeout after submission produces one recoverable operation, not a second execution.
- Process restart resumes the same submitted operation from durable state.
- Solana credentials use a blockhash obtained after destination confirmation.
- Payment credentials are not created until independent destination verification succeeds.
- Unit tests cover every state transition and policy boundary with deterministic clocks.
- Integration suites exercise live MPP, x402 EVM, x402 SVM, relay timeout, and recovery behavior.
- Formatting, types, build, audit, package-content, and coverage checks pass.

## 19. Delivery sequence

1. Add `agentFetch`, `PaymentAccount`, deadline propagation, and account events without relays.
2. Add `createAccount`, wallet adapters, balance reservations, and durable operation storage.
3. Add the generic `PaymentRelay` contract and a fake conformance relay.
4. Add an inventory-backed OUSD relay package and live integration suite.
5. Add Base and Solana x402 examples using the same account.
6. Add a canonical OUSD relay implementation when its burn/mint or lock/mint protocol exists.

## 20. Open questions

1. Should production relay accounts require an `OperationStore`, or may applications explicitly
   accept process-local recovery?
2. Which destination confirmation level is required for each supported chain?
3. Should relay spread be included in `source.amount`, represented entirely as `fee`, or both with a
   required total-cost field?
4. What source authorization formats will the first OUSD liquidity relay accept?
5. Should MPPx add an official SVM x402 method so one client can negotiate Tempo, Base, and Solana?
6. Which identity should a direct-credential relay expose if that future mode is added?
