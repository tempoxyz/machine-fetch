---
'machine-fetch': minor
---

Simplify the public API. Breaking changes and migrations:

| Before | After |
| --- | --- |
| `plan`, `runPlan` | `planPayment`, `fundPayment` |
| `PaymentPlan.kind === 'fund'` | `paymentPlan.funder !== undefined` |
| `Funder.supportsFundingSpend: true` | `Funder.enforcesFundingSpend: true` |
| `FundingReceipt.estimatedAmountIn`; `amountIn` falling back to the quote | `quotedAmountIn` always; `amountIn` only when actual spend is reported |
| `FundContext.signal?` | `FundContext.signal` (always provided by `fundPayment`) |
| `BoundedCrossChainRoute`, `EstimatedCrossChainRoute` | `CrossChainRoute<BoundedCrossChainQuote>`, `CrossChainRoute<EstimatedCrossChainQuote>` |
| `CrossChainSubmission`, `CrossChainResult` | removed |
| `EvmExec` | `EvmExecuteRequest`; `EvmQuoteRequest.maxSlippageBps` is required |
| `crossChainFund({ id })`, `privySwap({ id })` | `crossChainFund({ operationId })`, `privySwap({ operationId })` |
| `CrossChainRecoveryError` from `machine-fetch` | from `machine-fetch/funders/cross-chain` |
| `tempoOusd({ account, asset })` | `tempoOusd(account)` with canonical OUSD; spread and override `asset` for others |
| funder name `relay` | `cross-chain` |

`relayProtocol` accepts `name` so several Relay endpoints can be configured. `evmFund` no longer adds
`chainId` and `token` to requirement metadata.
