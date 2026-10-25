/**
 * Compile-time contracts for the public core types. Every `@ts-expect-error` line must fail to
 * compile; `pnpm check:tests` reports any that unexpectedly succeed.
 */
import { type Errors, Funder, MachineFetch, Payment, Policy } from 'machine-fetch'
import type { CrossChainFunder } from 'machine-fetch/cross-chain'
import { Evm } from 'machine-fetch/evm'
import { base } from 'viem/chains'
import { usdc } from 'viem/tokens'

declare const noContextClient: Payment.Client
declare const anyContextClient: Payment.Client<unknown>
declare const plainFunder: Funder.Funder
declare const contextFunder: Funder.Funder<{ autoSwap: false }>

// Funders without credential context fit every client; context-returning funders need a client that
// accepts their context.
MachineFetch.create({ client: noContextClient, funders: [plainFunder] })
MachineFetch.create({ client: anyContextClient, funders: [plainFunder, contextFunder] })
// @ts-expect-error a client without credential context cannot accept a context-returning funder
MachineFetch.create({ client: noContextClient, funders: [contextFunder] })

export const prepared: Payment.Preparation = {}
// @ts-expect-error preparations carry context only when the client accepts it
export const unexpectedContext: Payment.Preparation = { context: { autoSwap: false } }

// Acquired receipts must identify both sides of the acquisition.
export const available: Funder.Receipt = {
  status: 'available',
  network: 'eip155:8453',
  asset: '0x0000000000000000000000000000000000000001',
  amount: 1n,
}
// @ts-expect-error acquired receipts require input and output
export const incomplete: Funder.Receipt = { status: 'acquired', route: 'route' }

// Payment caps name their asset or currency.
export const assetCap: Policy.Policy = {
  maxPayment: [
    { network: 'eip155:8453', asset: '0x0000000000000000000000000000000000000001', amount: 1n },
  ],
}
export const displayCap: Policy.Policy = { maxPayment: { value: '1.50', currency: 'USD' } }
// @ts-expect-error a bare atomic amount applies to no particular asset
export const bareCap: Policy.Policy = { maxPayment: 1n }

// Balance replenishment has funding limits only.
export const topUp: CrossChainFunder.EnsureBalanceOptions = {
  minimum: 1n,
  target: 2n,
  operationId: 'top-up',
}
export const cappedTopUp: CrossChainFunder.EnsureBalanceOptions = {
  minimum: 1n,
  target: 2n,
  operationId: 'top-up',
  // @ts-expect-error maxPayment does not apply to replenishment
  maxPayment: { value: '1', currency: 'USD' },
}

// Errors carry no codes: narrow by class or namespaced name.
// @ts-expect-error errors have no code field
export const policyCode: Policy.PaymentPolicyError['code'] = 'LIMIT_EXCEEDED'
// @ts-expect-error a policy error is abstract; throw LimitExceededError or InvalidPaymentError
export const uncoded = new Policy.PaymentPolicyError('rejected')
export const funding = new Funder.FundingError('failed', { hint: 'Top up the wallet.' })

// Errors.ErrorType narrows by namespaced name to each class's own fields.
export function reconcile(error: Errors.ErrorType): string | undefined {
  if (error.name === 'Funder.FundingRecoveryError') return error.operationId
  // @ts-expect-error only FundingRecoveryError carries an operation ID
  if (error.name === 'Policy.LimitExceededError') return error.operationId
  // @ts-expect-error names are namespaced by module
  if (error.name === 'LimitExceededError') return undefined
  return undefined
}

// A reused cross-chain operation ID escapes paid requests, so the aggregate union names it too.
export function mismatchedOperation(error: Errors.ErrorType): string | undefined {
  if (error.name === 'CrossChainFunder.OperationMismatchError') return error.operation.id
  return undefined
}

// A LimitExceededError names the limit to change in its hint.
export const repaid = new Policy.LimitExceededError('already paid', { hint: 'Set allowRepay.' })

// A route refusal narrows to what funding needed; the type argument narrows the kind.
export function refusal(error: unknown): bigint | undefined {
  const limit = Funder.cheapestRefusal(error, Funder.FundingLimitError)
  if (limit) return limit.required - limit.limit
  const short = Funder.cheapestRefusal(error, Funder.SourceBalanceError)
  if (short) return short.required - short.held
  const any: Funder.Refusal | undefined = Funder.cheapestRefusal(error)
  // @ts-expect-error only a SourceBalanceError reports what the account holds
  return any?.held
}

// A custom funder may throw a refusal directly, so Payment.fund lists both by name.
export function fundRefusal(error: Payment.fund.ErrorType): bigint | undefined {
  if (error.name === 'Funder.SourceBalanceError') return error.held
  if (error.name === 'Funder.FundingLimitError') return error.limit
  return undefined
}

// Each function's ErrorType lists only what it can raise, plus GlobalErrorType.
export function planFailure(error: Payment.plan.ErrorType): string {
  if (error.name === 'Policy.LimitExceededError') return error.shortMessage
  // @ts-expect-error planning never funds, so it never raises a recovery error
  if (error.name === 'Funder.FundingRecoveryError') return error.operationId
  return error.message
}

// Optional fields accept an explicit undefined.
MachineFetch.create({
  client: noContextClient,
  funders: undefined,
  maxPayment: undefined,
  maxSlippageBps: undefined,
  payer: undefined,
  onPaymentReady: undefined,
  tokens: undefined,
})

// Evm.amount builds a per-asset limit from a Viem token.
export const limit: Policy.Policy = {
  maxPayment: [Evm.amount({ token: usdc, chainId: base.id, value: '0.10' })],
}
// @ts-expect-error amounts are decimal strings in the token's units
Evm.amount({ token: usdc, chainId: base.id, value: 100_000n })

// Every callback carries its operation ID; only onFundingComplete carries a receipt.
export const observers: MachineFetch.Observers = {
  onFundingComplete: (event) => void `${event.operationId}:${event.receipt.status}`,
  onPaymentFailed: (event) => void `${event.operationId}:${event.error.message}`,
  // @ts-expect-error only onFundingComplete carries a receipt
  onPaymentReady: (event) => void `${event.operationId}:${event.receipt}`,
}

// Adapters receive the request's payment context on every call.
export function send(client: Payment.BoundClient): Promise<Response> {
  // @ts-expect-error the payment context is required
  return client.fetch('https://example.com', undefined)
}

// A paid fetch takes its operation ID per request and still fits where plain Fetch is expected.
declare const fetcher: MachineFetch.MachineFetch
export const scoped: Promise<Response> = fetcher('https://example.com', { operationId: 'order-1' })
export const plain: typeof globalThis.fetch = fetcher
// @ts-expect-error operation IDs are strings
fetcher('https://example.com', { operationId: 1 })
// @ts-expect-error operation IDs are passed per request
fetcher.withOperation('order-1')

// A funder vouches only for configured metadata, listed by field name.
export const vouching: Funder.Funder = {
  name: 'configured',
  resolve: (requirement) => ({
    requirement: { ...requirement, currency: 'USD', decimals: 6 },
    trusted: ['currency', 'decimals'],
  }),
  prepare: () => undefined,
}
export const unvouched: Funder.Resolution = {
  requirement: {
    protocol: 'mpp',
    method: 'm',
    intent: 'charge',
    network: 'n',
    asset: 'a',
    amount: 1n,
  },
  // @ts-expect-error only currency and decimals can be vouched for
  trusted: ['amount'],
}

// Repaying under one operation ID is an explicit opt-in.
MachineFetch.create({ client: noContextClient, allowRepay: true })
// @ts-expect-error allowRepay is a boolean
MachineFetch.create({ client: noContextClient, allowRepay: 'yes' })

// Trusted token metadata names a network and asset with its currency and decimals; Evm.token builds
// it from a Viem token, and MachineFetch.create and Payment.plan take it alike.
export const baseUsdc: Payment.Token = Evm.token({ token: usdc, chainId: base.id })
MachineFetch.create({
  client: noContextClient,
  maxPayment: { value: '1', currency: 'USD' },
  tokens: [baseUsdc, { network: 'eip155:1', asset: '0xa0b8…', currency: 'USD', decimals: 6 }],
})
declare const requirement: Payment.Requirement
export const tokenPlan: Promise<Payment.Plan> = Payment.plan(requirement, {
  maxPayment: { value: '1', currency: 'USD' },
  tokens: [baseUsdc],
})
// @ts-expect-error tokens are trusted metadata entries, never bare addresses
MachineFetch.create({ client: noContextClient, tokens: [usdc.addresses[base.id]] })
// @ts-expect-error a Viem token lists several chains; Evm.token picks one
Payment.plan(requirement, { tokens: [usdc] })
// @ts-expect-error trusted metadata needs its decimals
MachineFetch.create({ client: noContextClient, tokens: [{ ...baseUsdc, decimals: undefined }] })
// @ts-expect-error the protocol client is required
MachineFetch.create({ maxPayment: { value: '1', currency: 'USD' } })
