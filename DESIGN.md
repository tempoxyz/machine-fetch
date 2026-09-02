# machine-fetch Design

The first half documents the implemented runtime. The account and relay model in the second half is
a proposed extension.

## Current request path

```text
application
    |
    | fetchPaid(request)
    v
MPP or x402 client
    |
    | selected payment challenge
    v
machine-fetch
  - normalize requirement
  - resolve trusted currency metadata
  - enforce payment policy
  - prepare the selected payment asset
    |
    v
MPP or x402 client
  - create credential
  - retry request
  - return paid response
```

The protocol client owns challenge discovery, challenge selection, credential construction, request
retry, and receipt parsing. `machine-fetch` runs only after a challenge has been selected and before
a credential is created. This prevents the package from becoming a second MPP or x402
implementation.

## Current module boundaries

| Module | Responsibility |
| --- | --- |
| `src/index.ts` | Bind a payment client, enforce policy, run one funding source, and emit events. |
| `src/types.ts` | Chain-neutral requirements, policy, funding, client, and event contracts. |
| `src/policy.ts` | Resolve policy defaults and reject unaffordable requirements. |
| `src/mppx.ts` | Adapt MPPx and normalize native MPP and translated x402 challenges. |
| `src/x402.ts` | Adapt the official x402 client without replacing its schemes or policies. |
| `src/evm.ts` | Check EVM balances and acquire an exact payment asset through trusted Viem routes. |
| `src/errors.ts` | Stable policy and funding error classes. |

The core has no runtime dependency on MPPx, x402, or Viem. Integrations remain optional subpath
imports.

## Current funding model

`MachineFetchOptions.sources` is an ordered list. Each source may normalize trusted metadata and
then prepare the selected requirement. The first source whose `resolve` method succeeds is used. A
source without `resolve` is a catch-all.

The included EVM source:

- resolves configured Viem token definitions;
- checks the destination token balance;
- quotes caller-configured exact-output routes;
- applies same-currency, slippage, and transaction-deadline policy;
- executes one route and verifies the resulting balance;
- serializes preparation per chain and account.

Tempo OUSD swaps do not use that source. They remain inside MPPx so the swap and payment can be
submitted atomically in one Tempo transaction.

## Current invariants

- The payment server cannot choose executable funding code.
- Policy runs before a payment credential is created.
- A display-currency ceiling fails closed without trusted currency and decimal metadata.
- Observer failures cannot alter payment control flow.
- Existing MPPx and x402 configuration remains authoritative.
- `fetchPaid.raw(...)` is the explicit non-paying escape hatch.

## Current limitations

- Funding begins only after the protocol client selects one challenge.
- `PaymentSource.prepare` represents one opaque preparation step, not a durable operation.
- `deadlineSeconds` constrains EVM route calldata but does not stop HTTP or RPC work.
- The EVM lock does not reserve a source balance across different destination chains or processes.
- A funding receipt describes one acquisition rather than a multi-step operation.
- There is no persistent operation identifier, status recovery, or ambiguous-settlement state.
- x402 sources cannot replace credential context; they must make funds available to the registered
  x402 signer.

## Target public model

The simple public interface is:

```ts
const fetchPaid = agentFetch({ client, account, policy })
```

`client` pays according to MPP or x402. `account` makes the selected payment asset available. The
account may own wallets on multiple networks and use explicitly configured relays. Callers should
not have to understand a separate portfolio, funding planner, or route graph.

The existing `machineFetch({ payment, sources, policy })` remains the low-level composition API.
`agentFetch` is an additive facade, and `PaymentAccount` is the single-account equivalent of the
existing source pipeline.

## Why `account`

An application experiences one machine payment account even when its balances live in several
wallets. The account owns:

- wallet addresses and chain-specific signers;
- trusted asset metadata and balances;
- local same-chain preparation;
- configured relay clients;
- source-balance reservations;
- operation recovery.

`portfolio` describes an internal implementation detail. It should not be a top-level user concept
or configuration key.

## Target request path

```text
raw request -> protocol client selects challenge -> normalize requirement
            -> account resolves trusted metadata -> payment policy
            -> account checks destination balance
                 | available -------------------------------+
                 | configured relay quote                   |
                 v                                          |
              reserve source -> authorize exact debit       |
              -> relay fills destination -> verify fill ----+
            -> recheck time budget -> create credential
            -> retry request -> receipt
```

There is no self-bridge path. Cross-network preparation always goes through a configured relay.

## Payment account boundary

A payment account has two phases:

1. `resolve` converts untrusted protocol fields into trusted network, asset, currency, and decimal
   metadata without moving funds.
2. `prepare` ensures the resolved destination balance exists before credential creation.

The split preserves the current fail-closed ordering: metadata resolution, then policy, then money
movement. An account implementation can use local balances, an atomic same-chain swap, or a relay.

Accounts do not select MPP or x402 challenges. Challenge selection stays with the protocol client.
Applications may configure MPPx `orderChallenges` or the x402 selector when they want network-aware
offer ordering. This keeps the core small and avoids duplicating protocol negotiation.

## Relay boundary

A relay accepts an exact-output funding objective:

```text
one configured source balance
    -> exact destination network, asset, account, and amount
    -> before an absolute deadline
```

The relay implementation decides how to satisfy it. Initial relays use pre-positioned liquidity and
internal netting. A future OUSD-native relay may use burn/mint or lock/mint. These are execution
details behind the same interface, not separate concepts in `agentFetch`.

Every relay is application-configured trusted code. Relays are never discovered from a payment
challenge, redirect, registry response, or quote. Remote relay data cannot introduce an executable
contract, program, approval target, or arbitrary transaction.

The initial delivery mode funds the client's destination wallet. The existing MPPx or x402 client
then creates a normal credential with its registered account. This preserves payer identity and
works with the existing x402 adapter, which intentionally rejects source-provided credential
context.

Direct relay-created credentials are a separate future payment-client integration. They change the
on-chain payer and must not be smuggled into the funding interface.

## Relay state machine

```text
quote -> validate -> reserve source -> authorize source debit
      -> destination submitted -> destination confirmed
      -> source settled -> complete
```

Terminal and recovery states:

```text
failed-before-submit  -> safe to retry with the same operation id
submitted-but-unknown -> reconcile; never create another operation
destination-confirmed -> safe to create the payment credential
```

For low latency, a relay verifies a narrowly bounded source authorization, fronts destination
liquidity, and settles the source asynchronously. The relay bears cross-network timing risk. It may
manage that risk through inventory, collateral, credit, or pre-deposits, but those mechanisms do not
change the client interface.

## Deadline model

One absolute deadline governs the whole preparation. It is the minimum of:

- the caller's request deadline;
- the MPP Challenge expiry, when present;
- the x402 `maxTimeoutSeconds` window;
- the relay quote expiry.

The account reserves a settlement margin before credential creation:

```text
usable funding time = earliest deadline - now - settlement reserve
```

A relay quote is eligible only when its conservative duration estimate fits inside the usable
funding time. `AbortSignal` stops work that has not been submitted. It cannot cancel an on-chain
transaction or a relay operation after submission.

After a submitted operation times out, the account returns an ambiguous result containing stable
references. It must reconcile that operation before retrying. A near-expiry MPP Challenge should be
refreshed before signing; an x402 EVM authorization or Solana blockhash should be created only after
destination funding is confirmed.

## OUSD evolution

Initial OUSD movement is liquidity-backed:

```text
OUSD source authorization -> relay inventory -> requested destination asset
```

A future canonical mechanism can replace the relay's internals:

```text
OUSD burn or lock -> attestation -> OUSD mint or unlock
```

Both return the same exact-output destination confirmation. The quote records a settlement model
for policy and observability, but applications do not branch on provider-specific mechanics.

## Concurrency and recovery

An account reserves balances by source network, asset, and address before authorizing a relay. The
reservation must cover the exact source amount plus bounded fees. Concurrent requests cannot quote
the same unreserved balance twice.

Every funding attempt has a stable operation ID derived from the request identity, selected payment
terms, and caller idempotency key. Relay execution and status calls use that ID. A production
account stores operation state durably so process restarts resume status reconciliation instead of
creating another debit.

Process-local locking is useful for optimization but is not authoritative across workers or hosts.

## Failure boundary

Relay source settlement and destination funding cannot generally share one atomic transaction. The
preferred ordering protects the client:

1. obtain an exact, quote-bound source authorization;
2. have the relay front destination liquidity;
3. verify the destination independently;
4. let the relay collect the authorized source amount.

This leaves the relay exposed to source-chain failure rather than exposing the client to an
unbacked destination promise. A relay may reject or require collateral before accepting that risk.

Once destination funding is confirmed, the payment protocol still has a separate failure boundary.
If credential submission fails, the destination balance remains in the client's wallet and can be
used by a fresh compatible challenge.

## Package boundaries

| Export | Responsibility |
| --- | --- |
| `machine-fetch` | Existing low-level core plus the future `agentFetch` and account contracts. |
| `machine-fetch/mppx` | MPPx client binding and challenge normalization. |
| `machine-fetch/x402` | Official x402 client binding. |
| `machine-fetch/evm` | Existing Viem-backed same-chain source. |
| `machine-fetch/account` | Account construction, wallet adapters, reservations, and relay orchestration. |
| Provider packages | Concrete relay implementations and their provider-specific dependencies. |

The core relay contract should be small. Concrete hosted relays, persistence adapters, and chain
SDKs should remain optional packages or subpaths.

## Security boundary

- Upstream payment clients own trusted origins, methods, schemes, and networks.
- The account owns trusted asset metadata and permitted source wallets.
- Each configured relay owns its remote-service trust and authentication.
- The core enforces payment and total funding budgets before source authorization.
- Wallet adapters construct bounded authorizations; they never sign opaque relay transactions.
- Destination balances and transaction references are verified through caller-configured RPCs.
- Credentials, signatures, relay authorization material, and balances are never logged.
