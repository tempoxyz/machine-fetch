import type { TrustedField } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type {
  AssetAmount,
  Money,
  PaymentPolicy,
  ResolvedPaymentPolicy,
} from '../interfaces/policy.js'
import { InvalidConfigurationError, InvalidPaymentError, LimitExceededError } from './errors.js'
import { immutableSnapshot } from './immutable.js'
import { assetKey, isAssetAmount, isTokenDecimals } from './validate.js'

const defaults = {
  sameCurrencyOnly: true,
  maxSlippageBps: 100,
  deadlineMs: 30_000,
} as const

/** Longest funding deadline; also keeps every derived timer far below the setTimeout limit. */
const maxDeadlineMs = 86_400_000

/** Resolved policies whose `deadlineMs` is the default, so a funder may apply its own. */
const defaultedDeadlines = new WeakSet<object>()

/** Bounds human-readable policy input before decimal expansion. */
const maxDecimalAmountLength = 1_024

/**
 * Rejects the nested `policy` option that flat policy fields replaced. Untyped callers, and options
 * built outside an object literal, would otherwise lose every limit without an error.
 */
export function assertFlatPolicy(options: object): void {
  if (Object.hasOwn(options, 'policy'))
    throw new InvalidConfigurationError(
      'The policy option was removed; pass maxPayment and the other policy fields directly',
    )
  assertRenamed(options, { deadlineSeconds: 'deadlineMs' })
}

/**
 * Rejects a duration option that a millisecond one replaced, such as `deadlineSeconds`, now
 * `deadlineMs`. Untyped callers, and options built outside an object literal, would otherwise
 * lose the setting without an error and run with a default.
 */
export function assertRenamed(options: object, renamed: Readonly<Record<string, string>>): void {
  for (const [removed, replacement] of Object.entries(renamed))
    if (removed in options)
      throw new InvalidConfigurationError(
        `${removed} was renamed ${replacement}; pass the duration in milliseconds`,
      )
}

/**
 * Resolves defaults and validates the policy fields of flat options once at construction time.
 * Only policy fields are read, so options may carry funders, observers, or adapter settings.
 */
export function resolvePolicy(options: PaymentPolicy = {}): ResolvedPaymentPolicy {
  assertFlatPolicy(options)
  // Not a spread over defaults: an explicit `undefined` keeps the default, while `null` from an
  // untyped caller still fails validation below.
  const pick = <key extends keyof typeof defaults>(key: key) =>
    options[key] === undefined ? defaults[key] : (options[key] as (typeof defaults)[key])
  const { maxPayment, maxFundingSpend } = options
  const resolved = immutableSnapshot({
    ...(maxPayment === undefined ? {} : { maxPayment }),
    ...(maxFundingSpend === undefined ? {} : { maxFundingSpend }),
    sameCurrencyOnly: pick('sameCurrencyOnly'),
    maxSlippageBps: pick('maxSlippageBps'),
    deadlineMs: pick('deadlineMs'),
  })
  if (
    !Number.isInteger(resolved.maxSlippageBps) ||
    resolved.maxSlippageBps < 0 ||
    resolved.maxSlippageBps > 10_000
  )
    throw new InvalidConfigurationError('maxSlippageBps must be an integer from 0 to 10000')
  assertDeadlineMs(resolved.deadlineMs, 'deadlineMs')
  if (typeof resolved.sameCurrencyOnly !== 'boolean')
    throw new InvalidConfigurationError('sameCurrencyOnly must be a boolean')
  if (resolved.maxPayment !== undefined)
    if (isAssetLimits(resolved.maxPayment)) assertAssetLimits(resolved.maxPayment, 'maxPayment')
    else assertMoney(resolved.maxPayment, 'maxPayment')
  if (resolved.maxFundingSpend) assertAssetLimits(resolved.maxFundingSpend, 'maxFundingSpend')
  if (options.deadlineMs === undefined) defaultedDeadlines.add(resolved)
  return resolved
}

/**
 * Applies a funder's own default deadline to a policy that left `deadlineMs` unset. An
 * explicit deadline always wins, so a caller can still shorten cross-chain funding.
 */
export function withDefaultDeadline(
  policy: ResolvedPaymentPolicy,
  deadlineMs: number | undefined,
): ResolvedPaymentPolicy {
  if (deadlineMs === undefined || !defaultedDeadlines.has(policy)) return policy
  return immutableSnapshot({ ...policy, deadlineMs })
}

/** Rejects a deadline that is not an integer from 1 to 86400000 milliseconds. */
export function assertDeadlineMs(value: unknown, name: string): void {
  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > maxDeadlineMs)
    throw new InvalidConfigurationError(`${name} must be an integer from 1 to ${maxDeadlineMs}`)
}

/**
 * Rejects a selected payment before funds or credentials are touched. A currency `maxPayment`
 * uses `currency` and `decimals` only when both are in `trusted`, meaning the matching funder's
 * `resolve` vouched for them from integrator configuration: a server that sends another currency
 * or understates decimals must not shrink the payment it is checked against.
 */
export function assertRequirement(
  requirement: PaymentRequirement,
  policy: ResolvedPaymentPolicy,
  trusted: ReadonlySet<TrustedField>,
): void {
  if (requirement.amount < 0n) throw new InvalidPaymentError('Payment amount cannot be negative')
  if (requirement.decimals !== undefined && !isTokenDecimals(requirement.decimals))
    throw new InvalidPaymentError('Payment decimals must be an integer from 0 to 255')
  const { maxPayment } = policy
  if (maxPayment === undefined) return
  if (isAssetLimits(maxPayment)) {
    const key = assetKey(requirement)
    const limit = maxPayment.find((limit) => assetKey(limit) === key)
    if (!limit) throw new LimitExceededError('Payment asset has no maxPayment limit')
    if (requirement.amount > limit.amount)
      throw new LimitExceededError('Payment exceeds maxPayment')
    return
  }
  if (!trusted.has('currency') || !trusted.has('decimals'))
    throw new InvalidPaymentError(
      'A currency maxPayment requires currency and decimals vouched for by a matching funder or configured token',
    )
  if (requirement.currency?.toUpperCase() !== maxPayment.currency.toUpperCase())
    throw new InvalidPaymentError('Payment currency cannot be compared with maxPayment')
  if (requirement.decimals === undefined)
    throw new InvalidPaymentError('Payment decimals are required to enforce maxPayment')
  if (requirement.amount > parseUnits(maxPayment.value, requirement.decimals))
    throw new LimitExceededError('Payment exceeds maxPayment')
}

/**
 * Parses a non-negative base-10 decimal without floating-point arithmetic. Precision beyond
 * `decimals` cannot be represented in the payment asset and is rejected.
 */
export function parseUnits(value: string, decimals: number): bigint {
  const match = decimalPattern.exec(value) as RegExpExecArray
  const fraction = match[2] ?? ''
  if (fraction.length > decimals)
    throw new InvalidPaymentError('maxPayment has more decimal places than the payment asset')
  return BigInt(`${match[1]}${fraction.padEnd(decimals, '0')}`)
}

/** Maximum input for a quoted amount under a slippage bound, rounded up. */
export function addSlippage(amount: bigint, basisPoints: number): bigint {
  return (amount * BigInt(10_000 + basisPoints) + 9_999n) / 10_000n
}

const decimalPattern = /^(\d+)(?:\.(\d+))?$/

function isAssetLimits(limit: Money | readonly AssetAmount[]): limit is readonly AssetAmount[] {
  return Array.isArray(limit)
}

/** Rejects a {@link Money} value that is not a non-negative decimal in a named currency. */
export function assertMoney(money: unknown, name: string): void {
  const { value, currency } = (money ?? {}) as Partial<Record<'value' | 'currency', unknown>>
  if (typeof currency !== 'string' || !currency.trim())
    throw new InvalidConfigurationError(`${name} currency must be a non-empty string`)
  if (
    typeof value !== 'string' ||
    value.length > maxDecimalAmountLength ||
    !decimalPattern.test(value)
  )
    throw new InvalidConfigurationError(`${name} value must be a non-negative decimal string`)
}

function assertAssetLimits(limits: readonly AssetAmount[], name: string): void {
  const keys = new Set<string>()
  for (const limit of limits) {
    if (!isAssetAmount(limit)) throw new InvalidConfigurationError(`Invalid ${name} limit`)
    const key = assetKey(limit)
    if (keys.has(key)) throw new InvalidConfigurationError(`Duplicate ${name} limit`)
    keys.add(key)
  }
}
