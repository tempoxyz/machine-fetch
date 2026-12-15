import type { PaymentPlan, TrustedField } from '../interfaces/funder.js'
import type {
  PaymentAuthorization,
  PaymentContext,
  PaymentRequirement,
} from '../interfaces/payment.js'
import type { AssetAmount, Money } from '../interfaces/policy.js'
import { InvalidConfigurationError, InvalidPaymentError, LimitExceededError } from './errors.js'
import { immutableSnapshot } from './immutable.js'
import { assertMoney, parseUnits } from './policy.js'
import { isPlan } from './prepare.js'
import { assetKey, isAssetAmount } from './validate.js'

/** A budget's total: a display amount in a reference currency, or an amount of one asset. */
export type BudgetTotal = Money | AssetAmount

/** The shape of a budget's amounts: {@link Money} for a currency total, else {@link AssetAmount}. */
export type BudgetAmount<total extends BudgetTotal> = total extends Money ? Money : AssetAmount

/**
 * A spending cap shared by concurrent payments, usable as machine-fetch's `authorize` hook. Each
 * authorized payment reserves its amount; machine-fetch commits it when a credential may have
 * reached the server and releases it when nothing was signed or sent.
 */
export type Budget<total extends BudgetTotal = BudgetTotal> = {
  /** Reserves the plan's amount, or throws when it does not fit the remaining budget. */
  <context>(plan: PaymentPlan<context>, context: PaymentContext): PaymentAuthorization
  /** The configured total. */
  readonly total: BudgetAmount<total>
  /** Total minus spent and reserved amounts. */
  remaining(): BudgetAmount<total>
  /** Amounts committed by payments whose credential may have reached a server. */
  spent(): BudgetAmount<total>
  /** Amounts held by payments in flight. */
  reserved(): BudgetAmount<total>
}

/** Options for {@link createBudget}. */
export type CreateBudgetOptions<total extends BudgetTotal = BudgetTotal> = Readonly<{
  /**
   * Most the budget lets payments spend. A currency total counts only payments whose currency and
   * decimals a matching funder vouched for; an asset total counts only payments in that asset.
   */
  total: total
}>

/** Creates a {@link Budget}; reservations are synchronous, so concurrent payments cannot overspend. */
export function createBudget<const total extends BudgetTotal>(
  options: CreateBudgetOptions<total>,
): Budget<total> {
  const total = immutableSnapshot(options.total) as BudgetTotal
  const money = !isAssetAmount(total)
  if (money) assertMoney(total, 'total')
  // Money amounts are kept as integers at `scale` decimal places, raised to fit each payment.
  let scale = money ? fractionDigits(total.value) : 0
  let limit = money ? parseUnits(total.value, scale) : total.amount
  let spent = 0n
  let reserved = 0n
  const rescale = (decimals: number) => {
    // Stryker disable next-line EqualityOperator: at decimals === scale the factor is 1, so rescaling changes nothing
    if (decimals <= scale) return
    const factor = 10n ** BigInt(decimals - scale)
    limit *= factor
    spent *= factor
    reserved *= factor
    scale = decimals
  }
  const units = (amount: bigint, decimals: number) => amount * 10n ** BigInt(scale - decimals)
  const amount = (value: bigint): BudgetTotal =>
    immutableSnapshot(
      money
        ? { value: formatUnits(value, scale), currency: total.currency }
        : { network: total.network, asset: total.asset, amount: value },
    )

  const authorize = <context>(plan: PaymentPlan<context>, _context: PaymentContext) => {
    if (!isPlan(plan))
      throw new InvalidConfigurationError('Payment plans must come from Payment.plan')
    const decimals = money ? currencyDecimals(plan.requirement, plan.trusted, total) : 0
    if (!money && assetKey(plan.requirement) !== assetKey(total))
      throw new LimitExceededError('Payment asset is outside the budget', {
        hint: 'Pay in the budget asset, or authorize this payment with another budget.',
      })
    rescale(decimals)
    const cost = plan.requirement.amount
    if (units(cost, decimals) > limit - spent - reserved)
      throw new LimitExceededError('Payment exceeds the remaining budget', {
        hint: 'Raise the budget total, or skip the request.',
      })
    reserved += units(cost, decimals)
    let open = true
    const close = () => {
      if (!open) return false
      open = false
      reserved -= units(cost, decimals)
      return true
    }
    return Object.freeze({
      commit() {
        if (close()) spent += units(cost, decimals)
      },
      release() {
        close()
      },
    })
  }
  return Object.freeze(
    Object.assign(authorize, {
      total: amount(limit),
      remaining: () => amount(limit - spent - reserved),
      spent: () => amount(spent),
      reserved: () => amount(reserved),
    }),
  ) as unknown as Budget<total>
}

/** Decimals of a payment counted against a currency total, which must be vouched for. */
function currencyDecimals(
  requirement: PaymentRequirement,
  trusted: readonly TrustedField[],
  total: Money,
): number {
  if (!trusted.includes('currency') || !trusted.includes('decimals'))
    throw new InvalidPaymentError(
      'A currency budget requires currency and decimals vouched for by a matching funder or configured token',
    )
  if (requirement.currency?.toUpperCase() !== total.currency.toUpperCase())
    throw new InvalidPaymentError('Payment currency cannot be compared with the budget')
  if (requirement.decimals === undefined)
    throw new InvalidPaymentError('Payment decimals are required to count it against the budget')
  return requirement.decimals
}

function fractionDigits(value: string): number {
  return value.split('.')[1]?.length ?? 0
}

/** Formats an integer at `decimals` places as a decimal string without trailing zeros. */
function formatUnits(value: bigint, decimals: number): string {
  if (decimals === 0) return value.toString()
  const digits = value.toString().padStart(decimals + 1, '0')
  const fraction = digits.slice(-decimals).replace(/0+$/, '')
  const integer = digits.slice(0, -decimals)
  return fraction ? `${integer}.${fraction}` : integer
}
