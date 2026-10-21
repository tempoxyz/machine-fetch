---
"machine-fetch": patch
---

Let `recover` confirm a cross-chain delivery a payment already spent. `CrossChain.Status` takes optional `destinationTxs`, and `CrossChainFunder.create` a `delivered` reader (defaulting to the first route's): once the named transactions transferred at least the operation's `amountOut` to the destination owner, recovery accepts it without the balance. Payment funding still needs the balance and now says when the operation delivered but the balance no longer covers the payment. `RelayProtocolRoute` reports Relay's destination hashes and, with `clients`, reads delivered amounts from their `Transfer` logs.
