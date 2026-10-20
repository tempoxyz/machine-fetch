---
"machine-fetch": patch
---

Harden the Viem-backed Relay route: non-Tempo quotes last until the request or order deadline so a deposit always follows its approval; fetch is called without a receiver for browsers and Workers; a missing gas figure is estimated as Tempo's single transaction or bounded for a dependent call; transient status, body, and receipt failures keep polling; balance reads wait for, and retry at, the delivery block; steps that name a request must share one ID; one caller's cancellation no longer fails a shared chain-registry load; and status checks at most eight destination transactions.
