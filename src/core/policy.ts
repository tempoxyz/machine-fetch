import type { PaymentRequirement } from '../interfaces/payment.js'
import type { FundingSpend, PaymentPolicy, ResolvedPaymentPolicy } from '../interfaces/policy.js'
import { PaymentPolicyError } from './errors.js'
import { immutableSnapshot } from './immutable.js'
import { isTokenDecimals } from './validate.js'

const defaults = {
  sameCurrencyOnly: true,
  maxSlippageBps: 100,
  deadlineSeconds: 30,
} as const

/** Bounds human-readable policy input before decimal expansion. */
const maxDecimalAmountLength = 1_024

/** Resolves defaults and validates a policy once at construction time. */
export function resolvePolicy(policy: PaymentPolicy = {}): ResolvedPaymentPolicy {
  const resolved = immutableSnapshot({ ...defaults, ...policy })
  if (
    !Number.isInteger(resolved.maxSlippageBps) ||
    resolved.maxSlippageBps < 0 ||
    resolved.maxSlippageBps > 10_000
  )
    throw new PaymentPolicyError('maxSlippageBps must be an integer from 0 to 10000')
  if (!Number.isInteger(resolved.deadlineSeconds) || resolved.deadlineSeconds <= 0)
    throw new PaymentPolicyError('deadlineSeconds must be a positive integer')
  if (typeof resolved.maxPayment === 'bigint' && resolved.maxPayment < 0n)
    throw new PaymentPolicyError('maxPayment cannot be negative')
  if (resolved.maxFundingSpend) {
    const keys = new Set<string>()
    for (const limit of resolved.maxFundingSpend) {
      if (
        !limit.network.trim() ||
        !limit.asset.trim() ||
        typeof limit.amount !== 'bigint' ||
        limit.amount < 0n
      )
        throw new PaymentPolicyError('Invalid maxFundingSpend limit')
      const key = spendKey(limit)
      if (keys.has(key)) throw new PaymentPolicyError('Duplicate maxFundingSpend limit')
      keys.add(key)
    }
  }
  return resolved
}

/** Rejects a selected payment before funds or credentials are touched. */
export function assertRequirement(
  requirement: PaymentRequirement,
  policy: ResolvedPaymentPolicy,
): void {
  if (requirement.amount < 0n) throw new PaymentPolicyError('Payment amount cannot be negative')
  if (policy.maxPayment === undefined) return
  if (typeof policy.maxPayment === 'bigint') {
    if (requirement.amount > policy.maxPayment)
      throw new PaymentPolicyError('Payment exceeds maxPayment')
    return
  }
  if (requirement.currency?.toUpperCase() !== policy.maxPayment.currency.toUpperCase())
    throw new PaymentPolicyError('Payment currency cannot be compared with maxPayment')
  if (requirement.decimals === undefined)
    throw new PaymentPolicyError('Payment decimals are required to enforce maxPayment')
  if (requirement.amount > parseUnits(policy.maxPayment.amount, requirement.decimals))
    throw new PaymentPolicyError('Payment exceeds maxPayment')
}

/** Parses a non-negative base-10 decimal without floating-point arithmetic. */
export function parseUnits(value: string, decimals: number): bigint {
  if (!isTokenDecimals(decimals)) throw new PaymentPolicyError('Invalid token decimals')
  if (typeof value !== 'string') throw new PaymentPolicyError('Invalid decimal amount')
  if (value.length > maxDecimalAmountLength)
    throw new PaymentPolicyError('Decimal amount is too long')
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value)
  if (!match) throw new PaymentPolicyError(`Invalid decimal amount: ${value}`)
  const fraction = match[2] ?? ''
  if (fraction.length > decimals) throw new PaymentPolicyError('Amount has too many decimal places')
  return BigInt(`${match[1]}${fraction.padEnd(decimals, '0')}`)
}

/** Maximum input for a quoted amount under a slippage bound, rounded up. */
export function addSlippage(amount: bigint, basisPoints: number): bigint {
  return (amount * BigInt(10_000 + basisPoints) + 9_999n) / 10_000n
}

/** Identifies the debited asset of a funding spend limit or fee. */
export function spendKey(spend: Pick<FundingSpend, 'network' | 'asset'>): string {
  return `${spend.network}:${spend.asset.toLowerCase()}`
}
