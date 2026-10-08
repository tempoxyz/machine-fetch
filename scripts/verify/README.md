# Resumable verification matrix

The Relay runner now defaults to `all`: 34 cases (24 read-only OUSD quotes, four
preflight checks, and six funded cases). The matrix is defined in
[`relay-matrix.json`](./relay-matrix.json), including dependencies, shared resources,
groups, and expected stages. Previously completed funded cases are imported and skipped.

```sh
(export WALLET_REGISTRY="$HOME/.local/share/machine-fetch/wallets/verification-8843/wallets.json" MAX_TOTAL_MICROUSD=4990000; pnpm verify all)
```

This command is user-operated and can spend funds. It retains the $4.99 aggregate cap,
all prior reservations, existing operations, and wallet records. No force-reset option.
`all` continues independent branches after errors; it does not use shell `&&` to decide
which suite runs. Cases execute serially because they share wallets and a budget.

Partial selections:

```sh
# Only unresolved payment cases plus their prerequisites:
WALLET_REGISTRY=... MAX_TOTAL_MICROUSD=4990000 pnpm verify payments
# One case plus prerequisites (MATRIX_CASES also accepts comma-separated case IDs):
WALLET_REGISTRY=... MATRIX_CASES=base-deposit-to-tempo pnpm verify all
# Read-only route quotes:
WALLET_REGISTRY=... pnpm verify quotes
```

Use the same registry path shown in the first command in place of `...`.
No `RESUME_CASE` is required for normal matrix runs. It remains supported to scope an
explicit `SETTLEMENT_TX_HASH` override. Rerunning retries unresolved selected cases;
completed quotes and funded cases skip. Chain/metadata preflights always refresh.
Unsupported Tempo-origin strict quotes remain terminal UNSUPPORTED observations and do not stop other rows.

## Durable results and recovery

`relay-2026-10-07/matrix-results.json`, beside the wallet registry, is the aggregate report:

- `definition`: the full case/stage matrix and dependencies.
- `cases`: PENDING, PASS, FAIL, UNSUPPORTED, BLOCKED, RUNNING, or RECOVERY_REQUIRED, attempt counts, times,
  redacted errors, and blocking case IDs.
- `stages`: observed stage evidence and explicit assertion outcomes. NOT_RUN stages were
  not observed; OBSERVED does not mean PASS. Successful prerequisites or an overall
  recovered payment do not fabricate missing historical stage evidence.
- `history`: prior case outcomes; `progress.jsonl` retains the full chronological event log.

The existing `results.json`, operations, authorization metadata, receipts, and ledger remain
intact. A result is persisted before execution and after each outcome. Persistence failures
stop the suite. A crash leaves RUNNING, which must pass the same reconciliation checks as
an unresolved operation. Funded failures are conservatively marked RECOVERY_REQUIRED.

Existing bridge operations reconcile before continuing. Verified completed payments return
without paying again. New top-ups persist their original absolute balance target before
submission, preventing repeated runs from adding another top-up. Ambiguous or still-valid
payment authorizations remain blocked; the scheduler never blindly retries a transfer.

Dependency failures block descendants only. An unresolved Base USDC payment also blocks
other cases using that same balance; the OUSD roundtrip remains independent. This is a real
funds dependency even though the client-adapter tests are logically separate. Failed RPC or
quote reads can retry safely. The process exits nonzero after completing all runnable cases
if any selected result is unresolved. The 34-case matrix covers the implemented Relay runner;
it does not claim to implement every state in the broader 50-state verification plan.

## Earlier narrow harness and diagnostic details

### Opt-in Tempo mainnet verification

This harness sends two $0.01 OUSD payments to a controlled merchant on Tempo mainnet.
It also checks free/raw requests, rejection before signing, cancellation, and currently
unavailable OUSD swap routes. It is deliberately separate from `pnpm test`.

```sh
WALLET_REGISTRY=/absolute/private/path/wallets.json \
  pnpm exec tsx --tsconfig examples/tsconfig.json test/mainnet/tempo.ts
```

The registry needs `wallets` entries with `role` (`payer` or `merchant`), `address`,
`keystore`, and `passwordFile`. The payer keystore must be named `keystore.json` and
readable by Foundry `cast wallet decrypt-keystore`. Keep both secret files outside
the repository, with restrictive permissions. The merchant does not sign.

The hardcoded deployment is Tempo mainnet OUSD
`0x20c0000000000000000000006a37da5c996874be`. RPC chain ID is independently checked.
The signer only accepts a single $0.01 OUSD transfer to the recorded merchant, using
OUSD for fees, with a maximum fee of $0.001. It rejects approvals, swaps, sponsorship,
and authorization lists. This is a deliberately narrow verification signer.

`mainnet-ledger.json` reserves the maximum debit before signing and never releases
reservations automatically. Its cumulative limit is $1. `mainnet-results.json` keeps
sanitized outcomes, block heights, balances, and receipt hashes. Successful cases
are skipped on rerun. A failed signed case blocks further runs until reconciled.
Do not delete reservations to retry an ambiguous payment. A filesystem lock prevents
concurrent runs; after a crash, reconcile the ledger before removing a stale lock.

The first-run cancellation probe was corrected to accept the adapter's synchronous
abort exception; historical results retain that initial harness failure. No signature
or balance change occurred in that probe.

## Local conformance probes

```sh
CONFORMANCE_RESULTS=/absolute/private/path/tempo-conformance.json \
  pnpm exec tsx --tsconfig examples/tsconfig.json test/e2e/tempo-conformance.ts
```

Uses disposable Docker chains and real swaps/payments. Records local wallet addresses
without retaining their private keys. Exercises target balances of 0, 5000, 9999,
10000, and 10001 units for a 10000-unit payment, then input lists excluding pathUSD.
Exits nonzero when observed behavior violates the expected shortfall/input restrictions.
With mppx 0.9.1, four of these seven probes fail; see the verification report.

Use a new result filename for each local run to preserve its disposable wallet records.

## Relay OUSD route matrix

Read-only, no wallet keys or spending:

```sh
QUOTE_RESULTS=/tmp/relay-quotes-new.json node --import tsx test/mainnet/relay-quotes.ts
```

Queries all six directions between Tempo, Base and Ethereum OUSD, at 0.01 and 0.05
exact output, in both contract and strict deposit-address modes. The output path must
not already exist. Quote success does not establish settlement success.

User-operated mainnet execution (review first; these commands spend funds):

```sh
WALLET_REGISTRY=/absolute/private/path/wallets.json \
  pnpm verify payments
WALLET_REGISTRY=/absolute/private/path/wallets.json \
  pnpm verify base-roundtrip
```

`payments` bootstraps Base merchant gas, then tests two 0.01 USDC payments through
Mppx and official x402 clients using Relay-funded balances. `base-roundtrip` bootstraps
payer gas, sends 0.05 OUSD to Base, then requests 0.01 OUSD back through a strict
Base deposit address. These cases have not completed mainnet verification.

The Relay runner shares the original $1 reservation ledger and process lock. It limits
source debits to 0.25 OUSD per route, prepares and bounds fees before signing, and
checks whole-source-operation capacity before approval. It values the entire native
balance at $10,000/ETH as a conservative fee envelope; this fixed valuation requires
review before use. Merchant receipts do not replenish budget. Remaining destination
inventory and failed reservations remain counted. The merchant signs Base settlements;
this differs from the Tempo-only runner above.

Records are written beneath `relay-2026-10-07` in the wallet registry directory.
Successful cases skip; ambiguous or submitted cases block retries pending reconciliation.
A failed quote-validation case retries only when no operation, reservation, or source
transaction exists for that case; its original failure is appended to retry history.
The existing `base-merchant-gas` result stopped at quote validation and remains failed;
the runner now permits its validation-only retry after checking those three records.
Submitted or ambiguous failures remain blocked. Inspect the local matrix report for current results and gaps.

The Relay runner accepts `MAX_TOTAL_MICROUSD=4990000` for a $4.99 aggregate
reservation ceiling, including existing reservations. It rejects ceilings above $4.99.
Without this variable it uses the recorded ledger limit. A new limit is persisted with
the next reservation; failed-case reconciliation guards remain active.

### Progress and failure diagnostics

The Relay runner emits timestamped JSON events to the terminal and `progress.jsonl`
in its run directory. Events show case/phase, quote amounts, budget reservations and
remaining capacity (micro-USD), source hashes/receipts, provider status changes, and
destination receipt checks. Final failures include bounded error-cause categories and
paths to the results, operation, and provider-status files. Raw exception messages,
stacks, credentials, signatures, and transaction calldata are never logged.

A provider `success` status means bridge completion, not merchant payment completion.
A failure while checking destination receipts must be reconciled using the persisted
operation and on-chain balances. Logging changes do not reset a failed case, submit
another deposit, or change the $4.99 ceiling. Older failures contain only the top-level
error name; their discarded causes cannot be recovered retroactively.

To resume a payment that stopped after bridging but before authorization, set
`RESUME_CASE=mppx-relay-payment` (or `x402-relay-payment`) when running `payments`.
Recovery requires a failed provider-status/receipt phase, a matching saved operation,
and an exact correspondence between all case reservations and recorded source debits.
Any additional reservation (including a payment authorization) blocks this recovery.
The runner checks current provider success, successful destination receipts, and enough
payer USDC before continuing. It preserves failure history and forbids new source
submissions for the recovered case. The library also reconciles the same operation
before creating the payment credential. Do not delete records to satisfy these checks.

Base mainnet USDC uses the EIP-712 domain `USD Coin`, version `2`. The local fixture
uses `USDC`; the mainnet runner overrides that fixture default. A mismatch returns
HTTP 402 before settlement. Regression tests cover rejection and successful verification
with mocked settlement. Future authorizations save nonce and validity metadata (never
signatures) to `payment-authorizations.json` for reconciliation. Older authorizations
lack that metadata, so the pre-authorization recovery mode must not bypass their guard.

The original Mppx domain-mismatch attempt can also be recovered with `RESUME_CASE`.
This narrowly scoped legacy path requires exactly one recorded authorization attempt,
source-only reservations plus its retained 0.01 payment reservation, and the original
`authorize-payment` failure. It waits for Base block time to exceed the logged signing
time plus 330 seconds (the inspected legacy server's five-minute challenge default,
plus margin), confirms the existing bridge and sufficient payer balance, and rejects
any payer-to-merchant USDC transfer since bridge delivery or nonzero merchant USDC.
It never releases the old reservation. Newer failures with saved authorization metadata
are excluded from this legacy path. If expiry is pending, the log reports `retryAfter`.

Receipt-backed payment recovery: `RESUME_CASE` can recognize a failure in
`verify-merchant-balance` when the saved HTTP result was 200 and the recorded
USDC authorization nonce appears in a successful transaction with the exact
payer-to-merchant transfer. It records PASS with the previous failure retained
and returns without creating a credential or submitting a transaction. The
original event sequence is marked unavailable, not inferred. Future payments
persist settlement hashes and compare balances at explicit pre-payment and
settlement blocks rather than an immediately queried, potentially stale `latest`.

Base's public RPC limits `eth_getLogs` to 500 blocks per request. Settlement recovery
now searches in bounded 500-block pages and prefers a persisted settlement hash.
For an older attempt whose hash was not saved, `SETTLEMENT_TX_HASH=0x...` supplies
that receipt directly, scoped to `RESUME_CASE`. It remains untrusted until the receipt
proves success, the recorded authorization nonce, token, payer, recipient and amount.
This avoids log searches and cannot authorize a new payment or bypass receipt checks.

## Permanent recovery fixes

- Base read RPCs now use the configured `BASE_READ_RPC_URL` (default: Base public RPC)
  with PublicNode fallback. These transports are used for reads only; signing/broadcast
  paths are unchanged. Public endpoints can restrict historical reads; a private archive
  RPC can be supplied without changing the runner. Never log that URL if it contains credentials.
- After a successful bridge receipt, funding balance reads use an explicit current block
  at least as recent as settlement. Four bounded retries accommodate RPC visibility delays.
  They never fall back to an old funded balance or initiate another deposit.
- Merchant broadcast hashes are saved before waiting for receipts. Cached hashes bypass
  log searches but still require matching authorization/transfer receipt verification.
- An explicit Tempo-origin strict-address rejection is `UNSUPPORTED`, not an ordinary
  failure. Other HTTP 400s remain failures. `GAS_IMPACT_TOO_HIGH` is recorded as an
  actionable provider code; amounts and budget caps are not increased automatically.

`UNSUPPORTED` is a terminal observation for that quote probe, not proof of a working route,
and cannot satisfy a downstream funding dependency. Existing failed quote rows are
reclassified only after another matching live provider rejection.

A lost source-transaction response is reconciled using the saved Relay request ID; it
never permits rebroadcast. Payment recovery requires a saved operation, matching debit
reservations, and no recorded payment authorization. Tempo initialization failures release
the run lock, and signed failures are saved before attempting optional RPC snapshots.
