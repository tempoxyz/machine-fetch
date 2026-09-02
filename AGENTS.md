# AGENTS.md

## Before changing code

- Read `README.md`, `SPEC.md`, `docs/API.md`, and `SECURITY.md`.
- Preserve existing public APIs unless the change is explicitly breaking.
- Check installed dependencies and upstream types; do not guess APIs.

## Documentation

- Keep `SPEC.md` aligned with current behavior. When public APIs, payment flows, policy, funding,
  routing, or protocol adapters change, update `SPEC.md` in the same change.

## Code

- Strict TypeScript, ESM, `.js` relative imports.
- Prefer types, plain functions, immutable data, and `as const` unions over classes or enums.
- Keep the payment core protocol- and chain-agnostic. Put integrations in subpath modules.
- Start concrete; extract only after repeated use.
- JSDoc every public export. Comments explain constraints, security, or non-obvious reasons.
- Never log keys, credentials, signatures, authorization headers, or unbounded upstream errors.

## Verification

- Add table-driven tests or fixtures for behavior changes.
- Run `pnpm check`, `pnpm test`, `pnpm build`, and `pnpm audit` before release.
- All commits must be signed and use Conventional Commits.
