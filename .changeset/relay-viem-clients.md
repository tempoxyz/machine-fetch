---
"machine-fetch": minor
---

`RelayProtocolRoute.create` takes Viem `clients` and verifies, signs, and tracks Relay steps itself; `guarantees`, `submit`, and `status` become optional overrides. `CrossChainFunder.create` reads the destination balance through a route's `balance` reader when `balance` is omitted.
