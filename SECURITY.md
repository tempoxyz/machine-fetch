# Security

## Reporting

Report vulnerabilities privately through GitHub Security Advisories. Do not open a public issue.

## Trust model

`machine-fetch` treats payment challenges and API responses as untrusted input. It enforces local
policy before asking an upstream client to create a credential. Malformed challenges fail closed:
amounts must have one canonical decimal spelling, EVM networks and chain IDs must be canonical, and
decimals must be valid, or the payment is rejected before funding or signing. Configure a
`maxPayment` ceiling in production. A per-asset ceiling needs no metadata and rejects every
unlisted asset. A currency ceiling trusts only the `currency` and `decimals` a matching funder
vouches for by listing them in a `Funder.Resolution`'s `trusted`, because a server can misstate
them; payments without vouched metadata are rejected, and a server value that conflicts with the
funder's is rejected too. A custom funder must list only fields it took from trusted token
configuration, never from the challenge; a bare requirement vouches for nothing. Policy bounds one
charge, so sessions, subscriptions, and other intents are rejected.

Without `allowRepay`, a wrapper signs at most one payment per operation ID, and Mppx clients make
one paid attempt per request. An ID whose credential was never produced, because signing failed or
was cancelled, may pay again; one that produced a credential may not. `operationId` is never sent
to the paid server: funding is idempotent under it, but payment idempotency needs server support.

Policy cannot be bypassed after validation. Funder resolution may only add missing metadata, and
`Payment.fund` accepts only plans issued by `Payment.plan`, so a copied or edited plan cannot carry a
weaker policy into funding.

Funders that deliver funds to a configured account check it against the payment's `payer` when one
is set, and reject before any funds move if they differ. Set `payer` on the wrapper, or pass it to
`Payment.fund` and `MppxFetch.extension`, so a misconfigured destination cannot receive funds for a
payment it will not sign. Without `payer`, the configured account is trusted to be the signer.

The EVM funder executes only routes supplied by the application. It never executes a router
address, calldata, approval target, or transaction supplied by the paid server. Route
implementations are trusted code and must independently validate their contracts, approvals,
quotes, and chain. Same-currency funding is capped at the shortfall plus `maxSlippageBps` at
parity, whatever the route quotes, and `maxFundingSpend` caps bounded routes' input before
execution (gas excluded). A bounded route that reports spending more than its `maxAmountIn` raises
`Funder.FundingRecoveryError`. Once a route executes, the account stays locked until it settles,
even after the caller cancels or the acquisition times out with `Funder.FundingRecoveryError`, so a
queued payment cannot buy the same shortfall twice. Nothing reserves a balance between preparation
and payment, so concurrent payments from one account can count the same balance.

The built-in Tempo funder vouches only for its configured tokens, and only on charges. Every
auto-swap input it offers has the requested token's decimals, so Mppx's cap keeps each swap's input
within the missing amount plus `maxSlippageBps` at parity, whatever the DEX quotes.

Cross-chain funders contact and execute only routes supplied by the application. Named adapters
are opt-in convenience integrations, not an endorsement or automatic trust grant. Relay quotes are
untrusted: adapters must strictly parse them and validate source and destination accounts, assets,
chains, exact output, and operation identity. The built-in Relay execution never signs provider
calldata: it rebuilds each call locally, binds a contract deposit to an order whose recomputed ID
pays the destination owner, and refuses to sign a transaction whose gas limit times fee cap
exceeds the declared gas fee. Every step must belong to the one Relay request it polls. It trusts
Relay's `/chains` registry for depository addresses, and a deposit-address quote's single-use
address. Custom execution callbacks own wallet signing, must
stay within the validated limits, and must validate every step they submit. Never retry through another
provider after ambiguous submission; reconcile the operation first.

- Same-currency cross-chain quotes cannot charge more than the output plus `maxSlippageBps` at
  parity, beyond the provider fees they declare; an over-spend a bounded route reports is surfaced
  for reconciliation.
- Relay orders must refund only to the sender and keep refunds open at least as long as the order;
  with the default `submit`, the request ID is saved before signing, and a request with no deposit
  settles as `refunded` after its order deadline. A custom `submit`'s reference is saved after it
  returns.

## Payment operations and recovery

Each paid request has an operation ID that funders use as the idempotency key for durable and
provider-side work: the cross-chain operation ID and the Privy idempotency key. Persist the ID
before a request whose funding must survive a crash, and retry only that same request under it. One
operation funds one payment; never reuse an operation ID for a different payment, and never fund again
under a new ID merely because a request failed.

`Funder.FundingRecoveryError` means funds may have moved. Reconcile its
`operationId`, using its `reference` when present, before any new funding. A local claim cannot
guarantee exactly-once effects at an arbitrary provider.

All cross-chain routes require durable atomic operation claims before submission. The store and
route implementations are trusted application code: keep saved identities immutable and make
provider status lookup work even when the submission response was lost. Never delete an ambiguous
operation to retry it; built-in stores release only operations proven unsubmitted, and reject stored
records that do not match the operation schema. Use `recover(operationId)` for status-only
reconciliation. A route that signs before broadcasting should await `saveReference` with the
signed transaction's hash first, so a crash after broadcast leaves a reference to reconcile.

`recover` may confirm a delivery from destination transactions a route names, read through the
application's own `delivered` reader rather than the provider. Machine-fetch verifies each
transaction's transfer to the destination owner but cannot prove it belongs to this operation, so a
route must name only transactions the provider attributes to it. Payment funding never accepts that
evidence in place of the destination balance.

Funding caps are per-operation, asset-denominated maximum debits, including all gas and approval
costs. A route must validate those maxima against the transactions it signs; an estimate is not
a bound. Missing accounting fails closed when caps are enabled. A payment client that can fund a
payment itself with debits it cannot bound, such as Mppx's Tempo machine-token route and its fee
token, marks the requirement `unboundedFunding`; any funding cap then rejects it before signing,
whichever funder matches. Payment price limits do not cap
bridge fees. Replenishment leaves wallet inventory, and separate operation IDs do not reserve
that inventory or provide a cumulative spending budget.

Provider-managed routes, including Privy wallet actions, do not enforce machine-fetch's quoted
`maxAmountIn`. They send exact-output and slippage parameters to the provider, then validate
terminal status, actual amounts, and destination balance. Quotes remain estimates. These routes
reject `maxFundingSpend`; use a bounded route or provider wallet policy when a pre-execution ceiling
is required. Persist wallet-action IDs. A lost action ID is ambiguous and must not trigger blind
resubmission.

Cancellation prevents later library submissions and credential creation when observed, but cannot
undo transactions already broadcast. Executors must check the signal before each external write.
`init.signal: null` opts a request out of cancellation entirely.

## Payment clients

Configure only trusted origins, networks, and methods on the upstream payment client. Keep the
default same-currency constraint unless explicit price-risk handling exists. Prefer narrowly scoped
wallet accounts and allowances.

Credential context crosses from funders into credential creation, so its type is checked at compile
time and adapters reject context they cannot use. x402 credentials are built entirely by the
registered scheme and accept no funder context.

A polyfilled `globalThis.fetch` pays without policy, so `MppxFetch.client` rejects one; create
Mppx clients with `polyfill: false`. A host that drives Mppx itself must sign through
`MppxFetch.createCredential`, never from `onChallengeReceived` or another Mppx event listener,
whose errors Mppx ignores.

A bound x402 client creates credentials only for requests sent through its binding; any other
credential creation on that client fails closed instead of skipping policy. After `dispose()`, a
wrapper or binding rejects every request before contacting the upstream client. `raw` Fetch always
bypasses payment handling and policy by design.

## Sensitive data

Do not place private keys in source, request metadata, lifecycle events, or errors. Funders and
observers must not log credentials, signatures, or authorization headers. Privy routes cap
provider text in error messages at 200 characters and keep the full upstream error only as `cause`.

## Local test dependencies

The local E2E tests load precompiled Uniswap factory, router, and quoter artifacts; they do not
compile Uniswap Solidity sources. Scoped pnpm overrides remove the unused OpenZeppelin source
dependencies from `@uniswap/swap-router-contracts` and `@uniswap/v3-periphery`. Revisit these
overrides if tests begin compiling those packages. Security scanning remains enabled.

## Built-in operation storage

Choose persistence explicitly. `MemoryStore.create` is disposable and cannot prevent duplicate submissions
after restart. `LocalStorageStore.create` requires Web Locks for cooperating same-origin tabs, but browser
storage can be cleared or evicted and is accessible to same-origin scripts. `FileStore.create` requires a
trusted local POSIX directory owned by the current user and not writable by group or others, since
anyone who can write it can forge or erase claims; it rejects any other. It uses private creation
modes and atomic immutable publication, creates at most 100 generations per operation ID while
still reading later ones that earlier versions wrote, and is not
intended for network filesystems or multiple hosts. Storage and quota errors stop funding;
there is no automatic volatile fallback. Store public operation metadata only, never credentials
or keys. Keep operation IDs and records until reconciliation and application retention
requirements allow removal; clearing a store cannot establish that a transfer failed.
