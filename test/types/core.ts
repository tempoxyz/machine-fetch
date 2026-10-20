/**
 * Compile-time contracts for the public core types. Every `@ts-expect-error` line must fail to
 * compile; `pnpm check:tests` reports any that unexpectedly succeed.
 */
import { type Errors, Funder, MachineFetch, type Payment, Policy } from 'machine-fetch'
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
export const displayCap: Policy.Policy = { maxPayment: { amount: '1.50', currency: 'USD' } }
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
  policy: { maxPayment: { amount: '1', currency: 'USD' } },
}

// Error codes are a closed set, narrowed by class.
export const policyCode: Policy.PaymentPolicyError['code'] = 'LIMIT_EXCEEDED'
// @ts-expect-error policy errors never report routing failures
export const wrongPolicyCode: Policy.PaymentPolicyError['code'] = 'NO_ROUTE'
export const recoveryCode: Funder.FundingRecoveryError['code'] = 'RECOVERY_REQUIRED'
// @ts-expect-error codes are not free-form strings
export const unknownCode: Errors.Code = 'TIMEOUT'
export const limitCode: Policy.LimitExceededError['code'] = 'LIMIT_EXCEEDED'
// @ts-expect-error each failure has its own class and code
export const wrongLimitCode: Policy.LimitExceededError['code'] = 'INVALID_PAYMENT'
// @ts-expect-error a policy error is abstract; throw LimitExceededError or InvalidPaymentError
export const uncoded = new Policy.PaymentPolicyError('rejected')
export const funding = new Funder.FundingError('failed')
// @ts-expect-error invalid options raise InvalidConfigurationError, not a funding error
export const misconfigured = new Funder.FundingError('failed', { code: 'INVALID_CONFIGURATION' })

// Errors.ErrorType narrows by namespaced name to each class's own fields.
export function reconcile(error: Errors.ErrorType): string | undefined {
  if (error.name === 'Funder.FundingRecoveryError') return error.operationId
  // @ts-expect-error only FundingRecoveryError carries an operation ID
  if (error.name === 'Policy.LimitExceededError') return error.operationId
  // @ts-expect-error names are namespaced by module
  if (error.name === 'LimitExceededError') return undefined
  return undefined
}

// Each function's ErrorType lists only what it can raise, plus GlobalErrorType.
export function planFailure(error: Payment.plan.ErrorType): string {
  if (error.name === 'Policy.LimitExceededError') return error.code
  // @ts-expect-error planning never funds, so it never raises a recovery error
  if (error.name === 'Funder.FundingRecoveryError') return error.operationId
  return error.message
}

// Optional fields accept an explicit undefined.
MachineFetch.create({
  client: noContextClient,
  funders: undefined,
  policy: { maxPayment: undefined, maxSlippageBps: undefined },
  payer: undefined,
  onPaymentReady: undefined,
})

// Evm.amount builds a per-asset limit from a Viem token.
export const limit: Policy.Policy = {
  maxPayment: [Evm.amount({ token: usdc, chainId: base.id, amount: '0.10' })],
}
// @ts-expect-error amounts are decimal strings in the token's units
Evm.amount({ token: usdc, chainId: base.id, amount: 100_000n })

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

// Operation-scoped fetches are plain Fetch functions.
declare const fetcher: ReturnType<typeof MachineFetch.create>
export const scoped: typeof globalThis.fetch = fetcher.withOperation('order-1')
