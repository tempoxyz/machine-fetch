import { PaymentPolicyError } from './errors.js'
import type { PaymentPolicy, PaymentRequirement, ResolvedPaymentPolicy } from './types.js'

const defaults = {
  sameCurrencyOnly: true,
  maxSlippageBps: 100,
  deadlineSeconds: 30,
} as const

/** Resolves defaults and validates a policy once at construction time. */
export function resolvePolicy(policy: PaymentPolicy = {}): ResolvedPaymentPolicy {
  const resolved = { ...defaults, ...policy }
  if (
    !Number.isInteger(resolved.maxSlippageBps) ||
    resolved.maxSlippageBps < 0 ||
    resolved.maxSlippageBps > 10_000
  )
    throw new PaymentPolicyError('maxSlippageBps must be an integer from 0 to 10000')
  if (!Number.isInteger(resolved.deadlineSeconds) || resolved.deadlineSeconds <= 0)
    throw new PaymentPolicyError('deadlineSeconds must be a positive integer')
  if (resolved.maxAtomicAmount !== undefined && resolved.maxAtomicAmount < 0n)
    throw new PaymentPolicyError('maxAtomicAmount cannot be negative')
  if (resolved.allowedOrigins)
    for (const origin of resolved.allowedOrigins) {
      const url = new URL(origin)
      if (url.origin !== origin)
        throw new PaymentPolicyError(`allowedOrigins must contain origins: ${origin}`)
    }
  return resolved
}

/** Rejects a request before network I/O when its origin is not allowlisted. */
export function assertOrigin(input: RequestInfo | URL, policy: ResolvedPaymentPolicy): void {
  if (!policy.allowedOrigins) return
  const url = input instanceof Request ? input.url : input.toString()
  const base = typeof globalThis.location === 'undefined' ? undefined : globalThis.location.href
  const origin = new URL(url, base).origin
  if (!policy.allowedOrigins.includes(origin))
    throw new PaymentPolicyError(`Origin is not allowed: ${origin}`)
}

/** Rejects a selected payment before funds or credentials are touched. */
export function assertRequirement(
  requirement: PaymentRequirement,
  policy: ResolvedPaymentPolicy,
): void {
  if (requirement.amount < 0n) throw new PaymentPolicyError('Payment amount cannot be negative')
  if (policy.allowedProtocols && !policy.allowedProtocols.includes(requirement.protocol))
    throw new PaymentPolicyError(`Payment protocol is not allowed: ${requirement.protocol}`)
  if (policy.allowedNetworks && !policy.allowedNetworks.includes(requirement.network))
    throw new PaymentPolicyError(`Payment network is not allowed: ${requirement.network}`)
  if (policy.maxAtomicAmount !== undefined && requirement.amount > policy.maxAtomicAmount)
    throw new PaymentPolicyError('Payment exceeds maxAtomicAmount')
  if (!policy.maxPayment) return
  if (requirement.currency?.toUpperCase() !== policy.maxPayment.currency.toUpperCase())
    throw new PaymentPolicyError('Payment currency cannot be compared with maxPayment')
  if (requirement.decimals === undefined)
    throw new PaymentPolicyError('Payment decimals are required to enforce maxPayment')
  if (requirement.amount > parseUnits(policy.maxPayment.amount, requirement.decimals))
    throw new PaymentPolicyError('Payment exceeds maxPayment')
}

/** Parses a non-negative base-10 decimal without floating-point arithmetic. */
export function parseUnits(value: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0)
    throw new PaymentPolicyError('Invalid token decimals')
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value)
  if (!match) throw new PaymentPolicyError(`Invalid decimal amount: ${value}`)
  const fraction = match[2] ?? ''
  if (fraction.length > decimals) throw new PaymentPolicyError('Amount has too many decimal places')
  return BigInt(`${match[1]}${fraction.padEnd(decimals, '0')}`)
}
