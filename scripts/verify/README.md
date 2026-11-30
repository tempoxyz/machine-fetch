# Mainnet verification

Two opt-in runners spend real funds on mainnet. They are user-operated and never part of
`pnpm test`. Review the code before running them.

| Command | Runner | Spends |
| --- | --- | --- |
| `pnpm verify [group]` | Relay route matrix ([`mainnet.ts`](./mainnet.ts)) | OUSD bridges, Base gas, USDC payments |
| `pnpm verify:tempo` | Tempo direct payments ([`tempo-runner.ts`](./tempo-runner.ts)) | Two $0.01 OUSD payments plus fees |

## Wallet registry

Both runners require `WALLET_REGISTRY`, an absolute path to a private `wallets.json`:

```json
{
  "wallets": [
    {
      "role": "payer",
      "address": "0x...",
      "keystore": "/private/payer/keystore.json",
      "passwordFile": "/private/payer/password"
    }
  ]
}
```

Provide one `payer` and one `merchant`. Each keystore file must be named `keystore.json` and
be readable by Foundry `cast wallet decrypt-keystore`. Keep keystores and password files
outside the repository with restrictive permissions. Keys are decrypted at startup and are
never logged. The Relay runner's merchant signs Base settlements; the Tempo runner's
merchant never signs.

## Shared state

Records are private (mode `0600`), and replaced files are written atomically. Never delete
or edit them to make a run proceed.

| Path | Contents |
| --- | --- |
| `mainnet-run.lock` | Exclusive lock shared by both runners. After a crash, reconcile before removing it. |
| `mainnet-ledger.json` | Shared debit ledger (below). |
| `mainnet-results.json` | Tempo runner results. |
| `relay/` | Relay runner records; see `RELAY_RUN_DIR` below. |

Paths are relative to the registry directory.

### Debit ledger

Both runners reserve each maximum debit in `mainnet-ledger.json`, in micro-USD, before
signing. Reservations are never released, so failed and ambiguous attempts, remaining
destination inventory, and merchant receipts never replenish the budget.

- A new ledger has a $1 cumulative limit (`1000000`).
- `MAX_TOTAL_MICROUSD` sets the limit for a run, up to $4.99 (`4990000`). Without it, the
  recorded limit applies. A new limit is persisted with the next reservation.
- Existing reservations always count against the limit; either runner accepts a limit
  raised by the other.

## Relay route matrix

```sh
WALLET_REGISTRY=/private/wallets.json MAX_TOTAL_MICROUSD=4990000 pnpm verify all
WALLET_REGISTRY=/private/wallets.json pnpm verify payments
WALLET_REGISTRY=/private/wallets.json MATRIX_CASES=base-deposit-to-tempo pnpm verify all
WALLET_REGISTRY=/private/wallets.json pnpm verify quotes
```

[`relay-matrix.json`](./relay-matrix.json) defines 34 cases with their dependencies, shared
resources, groups, and expected stages. `MATRIX_CASES` selects comma-separated case IDs;
prerequisites are always included.

| Group | Cases |
| --- | --- |
| `setup`, `diagnostics` | Relay chain metadata and Tempo, Base and Ethereum RPC chain IDs. Always rerun. |
| `quotes` | 24 read-only OUSD quotes: six directions, 0.01 and 0.05 exact output, contract and strict deposit-address modes. Spends nothing, but still loads both keys. |
| `payments` | Base merchant gas top-up, then one $0.01 Base USDC payment each through the mppx and x402 adapters, funded through Relay. |
| `base-roundtrip` | Base payer gas top-up, 0.05 OUSD Tempo to Base, then 0.01 OUSD back through a strict Base deposit address. |

`all` runs every group. Cases run serially because they share wallets and the ledger. A
failure blocks only its dependents, plus cases sharing an unresolved resource such as the
payer's Base USDC balance. Completed quotes and funded cases are skipped on rerun. A
Tempo-origin strict quote that Relay rejects is a terminal `UNSUPPORTED` observation; it
is not a working route and cannot satisfy a dependency. The process exits nonzero if any
selected case is unresolved.

### Spending bounds

The runner reconstructs Relay calls locally and never signs provider calldata. Each route
may debit at most 0.25 OUSD. Fees are prepared and bounded before signing, and capacity for
the whole source operation is checked before approval. Base gas is valued by the account's
entire native balance at a fixed $10,000/ETH, a deliberately conservative envelope that
needs review before relying on it. Each source transaction's gas limit times its fee cap, plus
the L1 data fee on Base, must also fit in what is left of the gas fee saved with the quote. Orders
must refund the payer on the source chain until the output deadline. A transaction is never
reserved or sent once its request is cancelled or past its deadline, and its reservation and
`source-transactions.json` entry name the request's operation ID. Named bounds are at the top of
[`mainnet.ts`](./mainnet.ts).

### Run directory

`RELAY_RUN_DIR` selects the directory for Relay records, relative to the registry directory
or absolute (default `relay`). The runner refuses any directory whose `results.json` does not
record every funded Relay case holding a ledger reservation, including new or empty directories,
because those cases can only be reconciled against their original records; pass that directory
instead.

| File | Contents |
| --- | --- |
| `matrix-results.json` | Case definitions, statuses, attempts, redacted errors, blockers, stage evidence, and history. |
| `results.json` | Funded case outcomes and failed phases. |
| `progress.jsonl` | Chronological event log, also printed to the terminal. |
| `<case>-operation.json` | Claimed cross-chain operation and its Relay request ID. |
| `<case>-status.json` | Last provider status and destination transaction hashes. |
| `<case>-target.json` | Original absolute balance target of a top-up. |
| `<case>-settlement.json` | Merchant settlement hash and block. |
| `source-transactions.json` | Submitted source transactions with input debit and maximum gas. |
| `payment-authorizations.json` | USDC authorization nonce and validity window, never signatures. |
| `validation-retry-history.json` | Previous outcome of every rerun or reconciled case. |

Case statuses are `PENDING`, `RUNNING`, `PASS`, `FAIL`, `UNSUPPORTED`, `BLOCKED`, and
`RECOVERY_REQUIRED`. A result is persisted before each case runs and after it finishes, and
a persistence failure stops the run. A crash leaves `RUNNING`; failed funded cases are
`RECOVERY_REQUIRED`. Stage evidence is `NOT_RUN`, `OBSERVED`, `PASS`, `FAIL`, or
`UNSUPPORTED`; `OBSERVED` is not `PASS`, and missing historical evidence is never inferred.

### Retry and reconciliation

The scheduler never blindly retries a transfer.

- **Rerun.** A failed or interrupted funded case reruns from the start, at any phase, only
  when it has no operation, reservation, or source transaction. Every signature is
  preceded by a reservation and every bridge submission by a claimed operation, so such a
  case has not signed anything.
- **Reconcile funding.** Otherwise the saved operation must report Relay `success` with
  successful destination receipts, and the case continues without submitting another source
  deposit. Top-ups keep their original absolute target, so a rerun never adds another
  top-up. A payment case must have stopped while submitting, confirming, or bridging its
  source transactions, with reservations exactly matching its source debits (allowing one
  extra reservation for a broadcast whose response was lost), no recorded payment
  authorization, and at least $0.01 of payer Base USDC. A lost source transaction response
  is reconciled through the saved Relay request ID, never rebroadcast.
- **Recover a settled payment.** A payment that failed at `verify-merchant-balance` after a
  logged HTTP 200 is marked `PASS`, keeping the previous failure, once a successful receipt
  proves the recorded authorization nonce, token, payer, merchant, and amount. The
  settlement hash comes from `<case>-settlement.json`, from `SETTLEMENT_TX_HASH` when
  `RESUME_CASE` names the case, or from a search of USDC `AuthorizationUsed` logs in
  500-block pages (the Base public RPC limit). Recovery never creates a credential or
  submits a transaction.

Anything else, including any recorded payment authorization without a proven settlement,
stops with a reconciliation error.

### Diagnostics

`progress.jsonl` events carry the case, phase, quote amounts, reservations and remaining
budget, transaction hashes and receipts, provider status changes, and destination receipt
checks. Failures record bounded error categories and the paths of the relevant records.
Raw exception messages, stacks, credentials, signatures, and calldata are never logged.
A provider `success` status means bridge completion, not payment completion.

### Base specifics

- Base USDC uses the EIP-712 domain `USD Coin`, version `2`; the local fixture default
  `USDC` is overridden. A mismatch returns HTTP 402 before settlement.
- Reads use `BASE_READ_RPC_URL` (default: Base public RPC) with a PublicNode fallback;
  signing and broadcast paths do not. Supply an archive RPC if public endpoints restrict
  historical reads, and never log a URL that contains credentials.
- After a bridge receipt, balances are read at a block no earlier than settlement, with four
  bounded retries for RPC visibility delays and no fallback to an older balance.
- Merchant settlement hashes are saved before waiting for receipts.

## Tempo direct payments

```sh
WALLET_REGISTRY=/private/wallets.json pnpm verify:tempo
```

Checks against Tempo mainnet OUSD (`0x20c0000000000000000000006a37da5c996874be`), after
confirming the RPC chain ID:

- A free response passes through, and a raw request returns 402, without signing.
- An over-limit price and a pre-aborted request reject before signing.
- GET and POST each pay $0.01 OUSD with an exact merchant receipt and a fee of at most
  $0.001.
- Exact-output OUSD swap quotes to pathUSD and USDC are recorded as `QUOTED` or `BLOCKED`
  with error categories, and payments that would need those routes reject without signing.

The signer accepts only a single $0.01 OUSD `transfer` or `transferWithMemo` to the recorded
merchant, paying fees in OUSD with a maximum fee of $0.001. It rejects approvals, swaps,
sponsorship, and authorization lists.

`mainnet-results.json` keeps one sanitized outcome per case ID, with balances, block
heights, receipt hashes, signature counts, and bounded error categories. Passed cases are
skipped. A failed case that signed blocks every later run until it is reconciled; that
failure is saved before optional RPC snapshots are collected.

## Local conformance probes

```sh
CONFORMANCE_RESULTS=/absolute/private/path/tempo-conformance.json \
  pnpm exec tsx --tsconfig examples/tsconfig.json test/e2e/tempo-conformance.ts
```

Runs real swaps and payments on disposable Docker chains and spends no mainnet funds. It
records local wallet addresses but not their keys. For a 10000-unit payment it starts from
balances of 0, 5000, 9999, 10000, and 10001 units and checks that only the shortfall is
acquired, then checks that input lists excluding pathUSD reject. It exits nonzero when
observed behavior differs. Use a new results file for each run to keep its disposable
wallet records.
