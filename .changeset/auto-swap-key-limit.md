---
"machine-fetch": patch
---

Budget an access key's spending limit for Tempo auto-swap. `autoSwap: { spendLimit }` reads the signer's remaining limit per input; because a swap's `approve` and the DEX's pull of the input each count against an access key, an input is offered only when its limit covers twice the maximum input. Ineligible inputs are dropped and the context asks Mppx 0.13.6+ to swap only from the rest (`fallback: false`), so a key that covers the input once no longer passes and then reverts in simulation.
