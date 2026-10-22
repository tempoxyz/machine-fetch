---
"machine-fetch": patch
---

Fund from an access key the chain has not published yet, as a fresh login's is until its first transaction. The Relay and Stargate routes read source balances with a bare `eth_call`, because viem's `readContract` sends from the client's account and an unpublished key fails that call with `KeyNotFound`. They also estimate gas as the signing account when it signs for the funding owner, so the quoted fee covers the authorization the key attaches to its first transaction. Before, submit refused with "gas exceeds the quoted fee".
