# Security

## Reporting

Report vulnerabilities privately through GitHub Security Advisories. Do not open a public issue.

## Trust model

`machine-fetch` treats payment challenges and API responses as untrusted input. It enforces local
policy before asking an upstream client to create a credential.

The EVM funder executes only routes supplied by the application. It never executes a
router address, calldata, approval target, or transaction supplied by the paid server. Route
implementations are trusted code and must independently validate their contracts, approvals,
quotes, and chain.

The relay source contacts and executes only providers supplied by the application. Named adapters
are opt-in convenience integrations, not an endorsement or automatic trust grant. Relay quotes are
untrusted: adapters must validate source and destination accounts, assets, chains, exact output,
and operation identity. Execution callbacks own wallet signing and must validate every step they
submit. Never retry through another provider after ambiguous submission; reconcile the stable
operation ID first.

All cross-chain routes require durable atomic operation claims before submission. The store and route
implementations are trusted application code: keep saved identities immutable and make provider
status lookup work even when the submission response was lost. A local claim cannot guarantee
exactly-once effects at an arbitrary provider. Never delete an ambiguous operation to retry it;
built-in stores release only operations proven unsubmitted. Use `recover(operationId)` for status-only
reconciliation. Each separate purchase needs a unique persisted operation ID, even for identical terms.

Funding caps are per-operation, asset-denominated maximum debits, including all gas and approval
costs. A route must validate those maxima against the transactions it signs; an estimate is not
a bound. Missing accounting fails closed when caps are enabled. Payment price limits do not cap
bridge fees. Replenishment leaves wallet inventory, and separate operation IDs do not reserve
that inventory or provide a cumulative spending budget.

Provider-managed routes, including Privy wallet actions, do not enforce machine-fetch's quoted
`maxAmountIn`. They send exact-output and slippage parameters to the provider, then validate
terminal status, actual amounts, and destination balance. Quotes remain estimates. These routes
reject `maxFundingSpend`; use a bounded route or provider wallet policy when a pre-execution ceiling
is required. Persist wallet-action IDs. A lost action ID is ambiguous and must not trigger blind
resubmission. Same-chain Privy swaps require a stable operation ID: reuse it only to reconcile one
acquisition, and issue a new ID for each later acquisition.

Cancellation prevents later library submissions and credential creation when observed, but cannot
undo transactions already broadcast. Executors must check the signal before each external write.

Configure only trusted origins, networks, and methods on the upstream payment client, and set a
`maxPayment` ceiling in production. Keep the default same-currency constraint unless explicit
price-risk handling exists. Prefer narrowly scoped wallet accounts and allowances.

## Sensitive data

Do not place private keys in source, request metadata, lifecycle events, or errors. Payment source
and observer implementations must not log credentials, signatures, or authorization headers.

## Local test dependencies

The local E2E tests load precompiled Uniswap factory, router, and quoter artifacts; they do not
compile Uniswap Solidity sources. Scoped pnpm overrides remove the unused OpenZeppelin source
dependencies from `@uniswap/swap-router-contracts` and `@uniswap/v3-periphery`. Revisit these
overrides if tests begin compiling those packages. Security scanning remains enabled.

## Built-in operation storage

Choose persistence explicitly. `memoryStore` is disposable and cannot prevent duplicate submissions
after restart. `localStorageStore` requires Web Locks for cooperating same-origin tabs, but browser
storage can be cleared or evicted and is accessible to same-origin scripts. `fileStore` requires a
trusted local POSIX directory, uses private creation modes and atomic immutable publication, and
is not intended for network filesystems or multiple hosts. Storage and quota errors stop funding;
there is no automatic volatile fallback. Store public operation metadata only, never credentials
or keys. Keep operation IDs and records until reconciliation and application retention requirements
allow removal; clearing a store cannot establish that a transfer failed.
