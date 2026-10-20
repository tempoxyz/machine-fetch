---
"machine-fetch": patch
---

Harden the Viem-backed Relay route: non-Tempo quotes last until the request deadline so a deposit always follows its approval; fetch is called without a receiver for browsers and Workers; a missing gas figure is estimated as Tempo's single transaction or bounded for a dependent call; transient status and receipt failures keep polling; balance reads wait for the delivery block; every step must share one request ID; one caller's cancellation no longer fails a shared chain-registry load; and status checks at most eight destination transactions.
