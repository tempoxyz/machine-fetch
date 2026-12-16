import type { Spend } from 'mppx/client'
import { InvalidConfigurationError, LimitExceededError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { createFunding } from '../core/prepare.js'
import { neverAborted } from '../core/time.js'
import { assertOperationId, assertPayer, isRecord } from '../core/validate.js'
import type { Funder } from '../interfaces/funder.js'
import type { MachineFetchOptions, PaymentRequirement } from '../interfaces/payment.js'
import type { FundingPolicy } from '../interfaces/policy.js'
import { parseAtomicAmount, parseNetwork } from './shared.js'

/** Options for {@link mppxFunder}: machine-fetch funders, the payer, and funding policy. */
export type MppxFunderOptions = Readonly<{
  /**
   * Ordered machine-fetch funders, such as an `EvmFunder` or a `CrossChainFunder`. As in
   * `MachineFetch.create`, only the first whose `resolve` matches a payment prepares funds; a
   * payment none matches is paid from the wallet's balance.
   */
  funders: readonly Funder[]
  /**
   * Account that signs the mppx credentials. Funders that deliver funds to an account reject a
   * payment they would fund for a different one. Unset, funders cannot check the payer.
   */
  payer?: string | undefined
  /**
   * Returns the operation ID of the payment mppx is about to sign, which cross-chain funders
   * record their durable operations under. Return the ID persisted for the request to recover
   * funding interrupted by a crash; use one ID per payment.
   * @default a random ID per payment
   */
  operationId?: ((context: Spend.Context) => string) | undefined
  /**
   * The `zone` passed to mppx's `tempo.charge`. mppx pays a Tempo charge that accepts this Zone
   * from the Zone balance, which funders do not top up, so such a charge is not funded. Its Zone
   * ID is `zoneId`, else derived from `client.chain.id`; its parent chain is
   * `client.chain.sourceId`, else derived from `client.chain.id`, as mppx reads them.
   */
  zone?:
    | Readonly<{
        client: Readonly<{
          chain?: Readonly<{ id: number; sourceId?: number | undefined }> | undefined
        }>
        zoneId?: number | undefined
      }>
    | undefined
}> &
  FundingPolicy

/** mppx client options, which mppx enforces itself before any funder runs. */
const mppxKeys = new Set(['authorize', 'maxPayment', 'tokens'])

/** `MachineFetch.create` options that apply to the whole paid request, not to funding. */
// Stryker disable BooleanLiteral: only the keys are read; the `true` values exist for the exhaustiveness check
const machineFetchKeys = Object.keys({
  allowRepay: true,
  authorize: true,
  maxPayment: true,
  onFundingComplete: true,
  onPaymentComplete: true,
  onPaymentFailed: true,
  onPaymentReady: true,
  onPaymentRequired: true,
  tokens: true,
} satisfies Record<Exclude<keyof MachineFetchOptions, keyof MppxFunderOptions>, true>)
// Stryker restore BooleanLiteral

/**
 * Adapts machine-fetch funders into one mppx funder. mppx checks `maxPayment` and `authorize`
 * and then calls it before signing; it plans the payment against the funding policy and runs the
 * first matching funder, so its rejection stops signing.
 */
export function mppxFunder(options: MppxFunderOptions): Spend.Funder {
  if (!isRecord(options))
    throw new InvalidConfigurationError('MppxFunder.from options must be an object')
  for (const key of machineFetchKeys)
    if (key in options)
      throw new InvalidConfigurationError(
        mppxKeys.has(key)
          ? `${key} is an mppx client option, which MppxFunder.from would ignore; pass it to Mppx.create or Fetch.from`
          : `${key} is not an MppxFunder.from option; mppx reports payments through its own events`,
      )
  const { funders, operationId, payer } = options
  if (!Array.isArray(funders) || funders.length === 0)
    throw new InvalidConfigurationError('funders must be a non-empty array')
  if (payer !== undefined) assertPayer(payer)
  if (operationId !== undefined && typeof operationId !== 'function')
    throw new InvalidConfigurationError('operationId must be a function')
  const zone = options.zone === undefined ? undefined : zoneOf(options.zone)
  const funding = createFunding(options)
  // One operation funds one payment: a second payment under an ID that funded one, or is funding
  // one, would make a durable funder resume or reject the earlier operation instead.
  const funded = new Set<string>()
  const inFlight = new Set<string>()
  return Object.freeze({
    async fund(requirement: Spend.Requirement, context: Spend.Context) {
      const { challenge } = context
      const converted = mppxRequirement({ requirement, challenge })
      if (zone && paysFromZone(converted, challenge, zone)) return
      const id = operationId ? operationId(context) : crypto.randomUUID()
      assertOperationId(id)
      if (funded.has(id) || inFlight.has(id))
        throw new LimitExceededError('Operation already funded a payment', {
          hint: 'Return a new operation ID from `operationId` for each payment.',
        })
      inFlight.add(id)
      try {
        const signal = context.signal ?? neverAborted()
        const prepared = await funding(
          converted,
          // Stryker disable next-line ConditionalExpression: funding drops an undefined payer itself
          Object.freeze({ operationId: id, signal, ...(payer === undefined ? {} : { payer }) }),
        )
        // mppx signs without funder context, so a funder that relies on it must fail closed.
        if (prepared?.context !== undefined)
          throw new InvalidConfigurationError('mppx funders cannot provide credential context')
        // mppx signs nothing for an expired challenge, so the ID stays free for a retry of the same
        // request, whose funder then reconciles the funding it ran. Funding rejects a request
        // canceled meanwhile itself, which leaves the ID free too.
        if (expired(challenge.expires)) return
        funded.add(id)
        // Keeps the latest 10,000 funded IDs, as `MachineFetch.create` does.
        if (funded.size > 10_000) funded.delete(funded.values().next().value as string)
      } finally {
        inFlight.delete(id)
      }
    },
  })
}

/** Options for {@link mppxRequirement}: what mppx hands a funder. */
export type MppxRequirementOptions = Readonly<{
  /** The payment mppx normalized from the selected challenge. */
  requirement: Spend.Requirement
  /** The selected challenge; its `realm` becomes the requirement's `resource`. */
  challenge: Spend.Context['challenge']
}>

/**
 * Converts the payment mppx hands its funders into a machine-fetch requirement. mppx sets
 * `currency` and `decimals` only from its own client configuration, never from the challenge.
 * mppx accepts more spellings of a network and an amount than machine-fetch, so a challenge whose
 * amount or EVM network is not canonical rejects with `Policy.InvalidPaymentError`.
 */
export function mppxRequirement({
  requirement,
  challenge,
}: MppxRequirementOptions): PaymentRequirement {
  const { amount, asset, currency, decimals, intent, method, network, protocol, recipient } =
    requirement
  // mppx reads the amount of both MPP and x402 challenges from `request.amount`.
  parseAtomicAmount(challenge.request.amount)
  return immutableSnapshot({
    protocol,
    method,
    intent,
    network: parseNetwork(network),
    asset,
    amount,
    ...(recipient === undefined ? {} : { recipient }),
    resource: challenge.realm,
    ...(currency === undefined ? {} : { currency }),
    ...(decimals === undefined ? {} : { decimals }),
  })
}

/** The Zone an mppx Tempo method pays from: its ID and the network of its parent chain. */
type Zone = Readonly<{ id: number; network: string }>

/** Reads a Zone the way mppx's `tempo.charge` does, rejecting one mppx could never pay from. */
function zoneOf(zone: unknown): Zone {
  const chain = isRecord(zone) && isRecord(zone.client) ? zone.client.chain : undefined
  if (!isRecord(chain) || !Number.isSafeInteger(chain.id))
    throw new InvalidConfigurationError('zone.client must have a chain')
  const scheme = zoneScheme(chain.id as number)
  const id = (zone as Readonly<{ zoneId?: unknown }>).zoneId ?? scheme?.id
  const parent = chain.sourceId ?? scheme?.parent
  // mppx pays only from a Zone ID below the Zone chain ID ranges.
  if (!Number.isInteger(id) || (id as number) <= 0 || (id as number) >= 421_700_000)
    throw new InvalidConfigurationError('zone must have a Zone ID')
  if (!Number.isSafeInteger(parent) || (parent as number) <= 0)
    throw new InvalidConfigurationError('zone must have a parent chain')
  return Object.freeze({ id: id as number, network: `eip155:${parent}` })
}

/** The Zone ID and parent chain mppx derives from a Zone chain ID, for the schemes it knows. */
function zoneScheme(chainId: number): Readonly<{ id: number; parent: number }> | undefined {
  if (chainId >= 2 ** 32) return { id: chainId % 2 ** 32, parent: Math.floor(chainId / 2 ** 32) }
  if (chainId > 1_424_310_000 && chainId < 1_424_320_000)
    return { id: chainId - 1_424_310_000, parent: 42_431 }
  if (chainId > 421_700_000 && chainId < 421_710_000)
    return { id: chainId - 421_700_000, parent: 4_217 }
  return undefined
}

/**
 * Whether mppx may pay a Tempo charge from the configured Zone instead of the Tempo balance: the
 * challenge accepts the Zone on its parent chain and allows a push payment without splits. mppx
 * also pays on Tempo when the client signs in pull mode or the Zone cannot settle before the
 * challenge expires; such a charge is not funded either, so it is paid from the Tempo balance.
 */
function paysFromZone(
  requirement: PaymentRequirement,
  challenge: Spend.Context['challenge'],
  zone: Zone,
): boolean {
  if (requirement.method !== 'tempo' || requirement.network !== zone.network) return false
  if (requirement.amount === 0n) return false
  const details = challenge.request.methodDetails
  if (!isRecord(details) || details.splits !== undefined) return false
  const { supportedModes, zones } = details
  if (Array.isArray(supportedModes) && !supportedModes.includes('push')) return false
  return zones === true || (Array.isArray(zones) && zones.includes(zone.id))
}

/** Whether mppx would refuse to sign a challenge that expires at `expires`. */
function expired(expires: string | undefined): boolean {
  return expires !== undefined && !(Date.parse(expires) > Date.now())
}
