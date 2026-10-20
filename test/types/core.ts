/**
 * Compile-time contracts for the public core types. Every `@ts-expect-error` line must fail to
 * compile; `pnpm check:tests` reports any that unexpectedly succeed.
 */
import {
  FundingError,
  type FundingRecoveryError,
  type LimitExceededError,
  type MachineFetchErrorCode,
  type MachineFetchErrorType,
  machineFetch,
  PaymentPolicyError,
} from 'machine-fetch'
import type {
  BoundPaymentClient,
  Funder,
  FundingReceipt,
  MachineFetchEvent,
  PaymentClient,
  PaymentPolicy,
  PaymentPreparation,
} from 'machine-fetch/interfaces'
import type { EnsureBalanceOptions } from 'machine-fetch/interfaces/evm'

declare const noContextClient: PaymentClient
declare const anyContextClient: PaymentClient<unknown>
declare const plainFunder: Funder
declare const contextFunder: Funder<{ autoSwap: false }>

// Funders without credential context fit every client; context-returning funders need a client that
// accepts their context.
machineFetch({ client: noContextClient, funders: [plainFunder] })
machineFetch({ client: anyContextClient, funders: [plainFunder, contextFunder] })
// @ts-expect-error a client without credential context cannot accept a context-returning funder
machineFetch({ client: noContextClient, funders: [contextFunder] })

export const prepared: PaymentPreparation = {}
// @ts-expect-error preparations carry context only when the client accepts it
export const unexpectedContext: PaymentPreparation = { context: { autoSwap: false } }

// Acquired receipts must identify both sides of the acquisition.
export const available: FundingReceipt = {
  status: 'available',
  network: 'eip155:8453',
  asset: '0x0000000000000000000000000000000000000001',
  amount: 1n,
}
// @ts-expect-error acquired receipts require input and output
export const incomplete: FundingReceipt = { status: 'acquired', route: 'route' }

// Payment caps name their asset or currency.
export const assetCap: PaymentPolicy = {
  maxPayment: [
    { network: 'eip155:8453', asset: '0x0000000000000000000000000000000000000001', amount: 1n },
  ],
}
export const displayCap: PaymentPolicy = { maxPayment: { amount: '1.50', currency: 'USD' } }
// @ts-expect-error a bare atomic amount applies to no particular asset
export const bareCap: PaymentPolicy = { maxPayment: 1n }

// Balance replenishment has funding limits only.
export const topUp: EnsureBalanceOptions = { minimum: 1n, target: 2n, operationId: 'top-up' }
export const cappedTopUp: EnsureBalanceOptions = {
  minimum: 1n,
  target: 2n,
  operationId: 'top-up',
  // @ts-expect-error maxPayment does not apply to replenishment
  policy: { maxPayment: { amount: '1', currency: 'USD' } },
}

// Error codes are a closed set, narrowed by class.
export const policyCode: PaymentPolicyError['code'] = 'LIMIT_EXCEEDED'
// @ts-expect-error policy errors never report routing failures
export const wrongPolicyCode: PaymentPolicyError['code'] = 'NO_ROUTE'
export const recoveryCode: FundingRecoveryError['code'] = 'RECOVERY_REQUIRED'
// @ts-expect-error codes are not free-form strings
export const unknownCode: MachineFetchErrorCode = 'TIMEOUT'
export const limitCode: LimitExceededError['code'] = 'LIMIT_EXCEEDED'
// @ts-expect-error each failure has its own class and code
export const wrongLimitCode: LimitExceededError['code'] = 'INVALID_PAYMENT'
// @ts-expect-error a policy error is abstract; throw LimitExceededError or InvalidPaymentError
export const uncoded = new PaymentPolicyError('rejected')
export const funding = new FundingError('failed')
// @ts-expect-error invalid options raise InvalidConfigurationError, not a funding error
export const misconfigured = new FundingError('failed', { code: 'INVALID_CONFIGURATION' })

// MachineFetchErrorType narrows by name to each class's own fields.
export function reconcile(error: MachineFetchErrorType): string | undefined {
  if (error.name === 'FundingRecoveryError') return error.operationId
  // @ts-expect-error only FundingRecoveryError carries an operation ID
  if (error.name === 'LimitExceededError') return error.operationId
  return undefined
}

// Every event carries its operation ID; narrowing by type exposes the event's own fields.
export function describe(event: MachineFetchEvent): string {
  if (event.type === 'funding.complete') return `${event.operationId}:${event.receipt.status}`
  if (event.type === 'payment.failed') return `${event.operationId}:${event.error.message}`
  // @ts-expect-error only funding.complete carries a receipt
  return `${event.operationId}:${event.receipt}`
}

// Adapters receive the request's payment context on every call.
export function send(client: BoundPaymentClient): Promise<Response> {
  // @ts-expect-error the payment context is required
  return client.fetch('https://example.com', undefined)
}

// Operation-scoped fetches are plain Fetch functions.
declare const fetcher: ReturnType<typeof machineFetch>
export const scoped: typeof globalThis.fetch = fetcher.withOperation('order-1')
