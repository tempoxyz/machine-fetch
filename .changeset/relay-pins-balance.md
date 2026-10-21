---
"machine-fetch": minor
---

Add two `RelayProtocolRoute.create` options. `depositories` pins the Relay depository the
application trusts, by chain ID: a `/chains` registry entry naming another one is refused, and so is
an order paying another one. `balance` (`true` to read through the source client, or a function)
reads the funding account's balance of the source asset before gas is estimated, and refuses a
quote it cannot cover, input and source-token gas together, with `Funder.SourceBalanceError`,
rather than sign a deposit that reverts. Pins are checked before any callback, so they also hold
with custom `guarantees` and `submit`.
