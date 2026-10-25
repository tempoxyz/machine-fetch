---
"machine-fetch": minor
---

The root entry no longer depends on Mppx: `MachineFetch.create` moved to `MppxFetch.create` in `machine-fetch/mppx` (with the `AutoSwap` types), and `mppx` is an optional peer. Every entry loads in Cloudflare Workers, `machine-fetch/stores/file` outside Node.js throws `Errors.InvalidConfigurationError` when used, and module return types (`MemoryStore.MemoryStore`, `RelayProtocolRoute.RelayProtocolRoute`, `MachineFetch.Options`, and others) are named so consumers' inferred declarations stay portable.
