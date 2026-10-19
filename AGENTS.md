# AGENTS.md

## Before changing code

- Read `README.md`, `SPEC.md`, `docs/API.md`, and `SECURITY.md`.
- Preserve existing public APIs unless the change is explicitly breaking.
- Check installed dependencies and upstream types; do not guess APIs.

## Documentation

- Documentation is Markdown only. `SPEC.md` states required behavior, `docs/API.md` holds type
  signatures and reference, `docs/INTEGRATIONS.md` holds guides, and `SECURITY.md` holds the trust
  model. Do not restate type signatures outside `docs/API.md`.
- When public APIs, payment flows, policy, funding, routing, or protocol adapters change, update
  `SPEC.md` and `docs/API.md` in the same change.

## Code

- Strict TypeScript, ESM, `.js` relative imports.
- Prefer types, plain functions, immutable data, and `as const` unions over classes or enums.
- Keep the payment core protocol- and chain-agnostic. Put integrations in subpath modules.
- Start concrete; extract only after repeated use.
- JSDoc every public export. Comments explain constraints, security, or non-obvious reasons.
- Never log keys, credentials, signatures, authorization headers, or unbounded upstream errors.

## Naming

Public names follow one pattern so a reader can predict them. Apply it to every new export.

- A factory is named `<scope><Kind>`, where Kind is the interface it returns: `…Fetch`
  (`MachineFetch`), `…Funder`, `…Route`, `…Store`, `…Requirement`, `…Account`
  (`EvmTokenAccount`), `…Token` (Viem `Token`), and `…Extension`. Scope is the protocol, chain,
  provider, or asset, such as `mppxFetch`, `crossChainFunder`, `relayProtocolRoute`, `fileStore`,
  and `baseUsdcAccount`.
- Add the route kind to the scope only when one provider offers several: `privyEvmRoute` and
  `privyCrossChainRoute`.
- `from<Client>` adapts an existing client into a `PaymentClient`: `fromMppx`, `fromX402`.
- Options types are the factory name in PascalCase plus `Options`: `CrossChainFunderOptions`.
- Use `operationId` for the identity of a paid request and its funding work, everywhere: payment
  context, events, route requests, durable operations, and recovery. Do not introduce synonyms.
- An address that holds a token is its `owner`; `account` means a wallet address elsewhere.

## Verification

- Add table-driven tests or fixtures for behavior changes.
- `pnpm test` enforces 100% coverage of `src/`. `pnpm test:mutation` runs Stryker over `src/`; it is
  too slow for pull requests, so the daily Mutation workflow runs it on `main` and tracks surviving
  mutants in one "Surviving mutants on main" issue. Run it locally (`--mutate <glob>` narrows it) when
  changing payment, policy, or funding logic. Kill new survivors with tests; mark a mutant
  equivalent inline (`// Stryker disable next-line <Mutator>: <reason>`) only when no test can
  observe it.
- Public API changes must update the reports in `api/` with `pnpm api:update`; CI fails when the built
  declarations drift from them. Compile-time contracts live in `test/types/`.
- Run `pnpm check`, `pnpm test`, `pnpm build`, and `pnpm audit` before release.
- All commits must be signed and use Conventional Commits.
