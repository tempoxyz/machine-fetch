---
"machine-fetch": minor
---

Add `machine-fetch/stargate`: `StargateRoute.create`, a bounded cross-chain route from Tempo through
Stargate's OFT that signs with Viem clients, a sibling of `RelayProtocolRoute`. It sizes the amount
sent with `quoteOFT` so the receipt covers the exact output, wraps LayerZero's messaging fee into
LZD, sends the five calls in one expiring Tempo transaction paying fees in the source token, saves
the signed transaction's hash before broadcasting, treats a reverted or dropped source transaction
as refunded, and tracks delivery through LayerZero Scan, reporting `destinationTxs`. `balance`
refuses a send the Tempo account cannot cover with `Funder.SourceBalanceError` before signing.
`StargateRoute.tempoUsdce` configures USDC.e on Tempo mainnet to native USDC on Base.
