---
"machine-fetch": patch
---

The built-in Tempo funder now funds and vouches for Tempo charges only: sessions, subscriptions and other intents get no auto-swap context and no trusted metadata. It vouches for `currency` and `decimals` from its configured tokens through `Funder.Resolution`, never from the challenge, and offers only auto-swap inputs with the requested token's decimals, so Mppx's parity bound on each swap's input holds whatever the DEX quotes.
