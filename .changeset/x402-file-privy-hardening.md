---
"machine-fetch": patch
---

The x402 adapter funds concurrent requests in parallel and serializes only signing, and rejects malformed server requirement fields with `Policy.InvalidPaymentError`. `FileStore` rejects directories owned by another user or writable by group or others, caps each operation ID at 100 generations, and removes its stale temporary files on creation. Privy routes fail closed on unrecognized wallet-action statuses and bound provider text in error messages to 200 characters.
