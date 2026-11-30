# Security

## Reporting

If you believe you've found a security vulnerability, do not report it in a GitHub issue, pull
request, or discussion. Email [security@tempo.xyz](mailto:security@tempo.xyz) instead. We acknowledge
reports within 5 days and follow up in more detail within 10 days.

machine-fetch is pre-1.0 and has not been audited, and it has no active bug bounty. Include the
affected version, entry point, and a reproduction, but never a live private key or credential.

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
charge, so sessions, subscriptions, and other intents are rejected, as is any x402 scheme other
than `exact`.

The `tokens` option of `MachineFetch.create` is trusted metadata too: when no matching funder
vouches for both fields, a payment whose network and asset match a configured entry takes that
entry's `currency` and `decimals`, and a server value that conflicts with them is rejected. List
only tokens you have checked, built with `Evm.token` from `viem/tokens` or your own `defineToken`
configuration, or written out by hand, never from a challenge or another server response: a wrong
asset or decimals there changes what a currency ceiling allows. Tokens never fund a payment or
change its asset, amount, or recipient.

Without `allowRepay`, a wrapper signs at most one payment per operation ID. An ID whose credential
was never produced, because signing failed or was cancelled, may pay again; one that produced a
credential may not. `operationId` is never sent
to the paid server: funding is idempotent under it, but payment idempotency needs server support.

A `Budget` with a currency total trusts only the currency and decimals that the matching funder or
a configured token vouches for from integrator configuration, the same rule as a currency `maxPayment`, so a server
cannot shrink what a payment counts against the budget. Budgets and `authorize` commit
conservatively: any payment whose credential may have reached the server counts as spent, including
a paid request that later fails or returns `402`.

Receipts from `MachineFetch.receipt` and `onPaymentComplete` are decoded server data: evidence, not
proof of settlement. Do not credit a payment on them without checking the chain.

Policy cannot be bypassed after validation. Funder resolution may only add missing metadata, and
`Payment.fund` accepts only plans issued by `Payment.plan`, so a copied or edited plan cannot carry a
weaker policy into funding.

Funders that deliver funds to a configured account check it against the payment's `payer` when one
is set, and reject before any funds move if they differ. Set `payer` on the wrapper, or pass it to
`Payment.fund`, or to `MppxFunder.from`, so a misconfigured destination cannot receive funds for a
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

machine-fetch no longer funds Tempo payments itself. mppx's `tempo.charge({ autoSwap })` swaps on
its own terms (`tokenIn`, `fallback`, `slippage`, `maxAmountIn`), and machine-fetch's funding policy,
`maxFundingSpend` included, does not bound it. mppx refuses those swaps and its machine-token route
whenever spend options (`maxPayment`, `authorize`, or `funders`) are set, so a payment that reaches
`MppxFunder` debits only its own asset, and a `maxFundingSpend` there bounds only the configured
funders. Cap a swapping mppx client with the method's `maxAmount`. An `autoSwap` `maxAmountIn`
replaces mppx's cap of the shortfall plus `slippage` at parity, so the swap then spends up to the DEX
quote plus `slippage`; leave it unset unless that is the bound you want.

`maxPayment` and `maxAmount` bound one payment. An mppx client pays a new challenge each time a
paid retry is answered with another `402`, up to `maxPaymentRetries` (default 3) payments per
request, so a server can charge one request several times, each within the limit, and with
`MppxFunder` each payment is funded too. Set `maxPaymentRetries: 1` on every mppx client that pays,
and an `authorize` budget to cap the total.

`MppxFunder` funds a payment under one operation ID at most once per funder. mppx tells funders
nothing after funding, so the ID stays used unless mppx could not sign because the challenge
expired during funding; after a signing failure, retry the ID through a new `MppxFunder.from`,
whose durable funder reconciles the earlier funding. With a `zone` on mppx's `tempo.charge`, pass
the same `zone` to `MppxFunder.from`: mppx pays a charge that accepts the Zone from the Zone
balance, and the funder skips it instead of topping up a Tempo balance the payment does not spend.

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
  with the default `submit` or the default `status`, the request ID is saved before signing and
  names the submission, so the default status never polls Relay with a custody or other foreign
  reference, and a request with no deposit settles as `refunded` after its order deadline. Only a
  custom `submit` with a custom `status` has its own reference saved, after it returns.

Access keys with cross-chain funding: set the Tempo source `from.owner` to the root account, and
sign with a source client whose account is an access key for that root. Give the route a
`spendLimit` reader (for example Viem's `Actions.accessKey.getRemainingLimit`) so a key whose limit
cannot cover the approve and the pull is refused before signing. On the destination, the x402 payer
on Base must be `to.owner`: funds are delivered only to the account that signs the payment. Any
amount delivered beyond the payment (slippage, rounding, a later failed payment) stays in the
custody of that Base payer key. A Relay order must refund `from.owner` (the root) on the source
chain in the source asset, and may also refund the same address on the destination chain in the
destination asset, so reconcile a refund on both chains. Sweep or cap the payer's balance
accordingly; machine-fetch never moves leftovers back.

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
payment itself with debits it cannot bound marks the requirement `unboundedFunding`; any funding
cap then rejects it before signing, whichever funder matches. Payment price limits do not cap
bridge fees. `Funder.quote` is read-only, and `Payment.quote` re-checks every quote against
`maxFundingSpend`. Replenishment leaves wallet inventory, and separate operation IDs do not reserve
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

A polyfilled `globalThis.fetch` pays without policy, so `X402Fetch.client` rejects an x402
transport that is an mppx payment wrapper; create mppx clients with `polyfill: false`. With mppx,
its own client enforces `maxPayment` and budgets before `MppxFunder` funders run, and a funder's
rejection stops signing. `MppxFunder` rejects a challenge whose amount or EVM network is not
canonical, which mppx itself accepts, before funding, so mppx does not sign it.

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

## Runtimes

Every entry runs in browsers and Cloudflare Workers (workerd).
`FileStore` needs Node.js filesystem access and throws a configuration error elsewhere instead of
falling back to another store.

## Built-in operation storage

Choose persistence explicitly. `MemoryStore.create` is disposable and cannot prevent duplicate submissions
after restart. `LocalStorageStore.create` requires Web Locks for cooperating same-origin tabs, but browser
storage can be cleared or evicted and is accessible to same-origin scripts. `FileStore.create` requires a
trusted local POSIX directory owned by the current user and not writable by group or others, since
anyone who can write it can forge or erase claims; it rejects any other. It uses private creation
modes and atomic immutable publication, creates at most 100 generations per operation ID while
still reading later ones that earlier versions wrote, and is not
intended for network filesystems or multiple hosts. Storage and quota errors stop funding;
there is no automatic volatile fallback. Operation `metadata` is stored in plain text alongside the
operation; never put keys, credentials, or other secrets in it. Keep operation IDs and records until
reconciliation and application retention requirements allow removal; clearing a store cannot
establish that a transfer failed.

Pruning deletes the claim that blocks a second funding under the same operation ID: after `prune`,
a claim for a pruned ID succeeds again. Never reuse an operation ID, and prune only operations old
enough that no retry or recovery for them can still arrive. `FileStore` publishes a prune marker
before deleting anything, and every read and claim checks it, so a worker racing a prune never sees
a submitted operation as unsubmitted or attaches a stale reference or release to a later claim.
Workers on 0.4 do not check prune markers: prune a shared directory only once every worker runs
this version. They also ignore completion files, so, as before this version, a 0.4 worker may
release an operation completed without a reference, and a 0.4 claim may then start a new generation
for its ID; release only follows a submission proven not to have happened, so this does not open a
second submission of a landed one. Reference files hold only what 0.4 reads, so 0.4 workers keep
listing and reading every operation.
