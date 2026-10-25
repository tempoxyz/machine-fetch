# Contributing

Thanks for your interest in machine-fetch. Read this guide **before opening a pull request**.

machine-fetch signs payments, so changes are reviewed for safety first. Report vulnerabilities
privately as described in [SECURITY.md](./SECURITY.md), never in a public issue or pull request.

## Rules

1. Discuss significant API or behavior changes in an [issue](https://github.com/tempoxyz/machine-fetch/issues/new/choose)
   before writing them.
2. Contributors must be humans, not bots. You may use coding agents, but you own and must
   understand every line you submit.
3. Every commit must be [signed](https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits)
   and follow [Conventional Commits](https://www.conventionalcommits.org), such as
   `fix(policy): reject a zero maxPayment`.
4. Follow the conventions in [AGENTS.md](./AGENTS.md): naming, JSDoc on every export, typed
   errors, and the documentation rules below. They apply to people and agents alike.

## Set up

You need Node.js 22 or later and pnpm 10 (`corepack enable` installs the version
`package.json` pins). The end-to-end examples also need Docker Compose.

```bash
git clone https://github.com/tempoxyz/machine-fetch.git
cd machine-fetch
pnpm install
```

## Check your change

| Command | What it does |
| --- | --- |
| `pnpm check` | Formatting (Biome) and type checks for the source, tests, and examples |
| `pnpm test` | Unit, integration, and fixture tests, with 100% coverage of `src/` |
| `pnpm test:unit`, `pnpm test:integration` | A partial run |
| `pnpm test:e2e [example]` | The Docker Compose examples, such as `pnpm test:e2e swap-and-pay` |
| `pnpm test:mutation` | Stryker over `src/`; slow, so narrow it with `--mutate <glob>` |
| `pnpm check:api` | Fails when the public API drifts from `api/` or an export is undocumented |
| `pnpm api:update` | Rebuilds and rewrites the reports in `api/` after an intended API change |
| `pnpm docs:api` | Rebuilds and regenerates `docs/API.md` from TSDoc |
| `pnpm check:docs` | Fails when `docs/API.md` or the README diagrams are stale, a guide snippet does not type-check, or a link is broken |
| `pnpm check:package` | After `pnpm build`, type-checks the packed package with TypeScript 5.0 to 7 |

Add table-driven tests for behavior changes; tests sit next to the code they cover. Payment,
policy, and funding changes should also survive `pnpm test:mutation --mutate <files>`.

## Documentation

Documentation is Markdown only:

- [`SPEC.md`](./SPEC.md) states required behavior. Update it in the same pull request when a
  public API, payment flow, policy, funder, route, or adapter changes.
- [`docs/API.md`](./docs/API.md) is generated from TSDoc by `pnpm docs:api`. Edit the JSDoc in
  `src/`, never the file.
- [`docs/INTEGRATIONS.md`](./docs/INTEGRATIONS.md) holds guides and [`SECURITY.md`](./SECURITY.md)
  the trust model.
- `ts` snippets in the README and guides are type-checked: import what a snippet uses; values your
  app owns, such as `account`, are declared in [`scripts/docs/snippets.d.ts`](./scripts/docs/snippets.d.ts).
  Mark a deliberately partial snippet `` ```ts skip-check ``.

Write `mppx` in lowercase in prose; `Mppx` is only the identifier in code.

## Submit a pull request

- Title it as a Conventional Commit in the imperative mood: `feat(evm): add a route timeout`.
- Fill in the [pull request template](./.github/pull_request_template.md).
- Keep unrelated changes out, and say how you tested the change.

CI runs the checks above. If one fails, read its log in the GitHub UI.

## Versioning

Releases use [Changesets](https://github.com/changesets/changesets). A change to the published
package (code, types, JSDoc, or packaged docs) needs one; CI, tests, and repository files do not.
Run `pnpm changeset`, or add `.changeset/<slug>.md`:

```md
---
"machine-fetch": patch
---

Fixed a thing users notice, in one to three sentences.
```

Before 1.0, a breaking change or new public API is `minor` and everything else `patch`. Write
changesets in the past tense, without headings, and extend an existing changeset in your branch
rather than adding a second one for the same change.
