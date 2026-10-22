---
"machine-fetch": patch
---

Fund from an access key the chain has not published yet, as a fresh login's is until its first transaction. Every view read (the Relay and Stargate routes' source balances, Stargate's `quoteOFT` and `quoteSend`, and the EVM funder's default `balanceOf`) is now a bare `eth_call` that names no sender. viem's `readContract` sends from the client's account, and an unpublished key fails that call with `KeyNotFound`. They also estimate gas as the signing account when it signs for the funding owner, so the quoted fee covers the authorization the key attaches to its first transaction. Before, submit refused with "gas exceeds the quoted fee".
