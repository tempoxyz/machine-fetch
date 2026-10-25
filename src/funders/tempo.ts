import { type Address, getAddress } from 'viem'
import { ousd, pathusd, type Token, usdce } from 'viem/tokens'
import { failureCause } from '../core/concurrent.js'
import {
  FundingError,
  FundingLimitError,
  InvalidConfigurationError,
  NoRouteError,
  SourceBalanceError,
} from '../core/errors.js'
import { addSlippage } from '../core/policy.js'
import { acquiredReceipt, availableReceipt } from '../core/receipt.js'
import {
  assetKey,
  isEvmAddress,
  isEvmNetwork,
  isRecord,
  isTokenDecimals,
} from '../core/validate.js'
import type {
  FundContext,
  Funder,
  FundingQuote,
  PaymentPreparation,
  QuoteContext,
} from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import type { AssetAmount } from '../interfaces/policy.js'

/**
 * Tokens trusted and swapped from by default, on every Tempo chain Viem lists them for: mppx's own
 * default inputs (pathUSD, USDC.e, and OUSD).
 */
const defaultTokens: readonly Token[] = [pathusd, usdce, ousd]

/** Every TIP-20 token address starts with this 12-byte prefix; other addresses are not on Tempo. */
const tip20Prefix = '0x20c000000000000000000000'

/** Fields the funder vouches for: both come from its configured token list, never the server. */
const trusted = Object.freeze(['currency', 'decimals'] as const)

/** Route name in the funder's receipts and quotes: the Tempo Stablecoin DEX, through Mppx. */
const route = 'tempo'

/**
 * Tempo auto-swap settings for mppx charges. `false` never swaps; `true` swaps from the default
 * inputs (pathUSD, USDC.e, and OUSD, on the Tempo chains Viem lists them for); `{ tokens }` also
 * trusts and swaps from the given Viem tokens, first and in order, and `{ tokens, only: true }`
 * swaps from those tokens alone. mppx swaps only from the inputs machine-fetch offers
 * (`fallback: false`), and only inputs with the requested token's decimals are offered, so the
 * parity bound on each swap's input holds in every input's units.
 */
export type TempoAutoSwap =
  | boolean
  | Readonly<{
      /**
       * Viem tokens to swap from first, in order, on each Tempo chain in their `addresses`;
       * addresses on other chains are ignored, and a token with no TIP-20 address is rejected.
       * They are also trusted payment tokens: a Tempo payment in one resolves the token's
       * `currency` and `decimals`, which a currency `maxPayment` needs. Each must declare a
       * `currency`.
       * @default []
       */
      tokens?: readonly Token[] | undefined
      /**
       * `true` swaps only from `tokens`, never from the default inputs, which stay trusted payment
       * tokens. Requires at least one token.
       * @default false
       */
      only?: boolean | undefined
      /**
       * Reads how much of a token the signer may still spend, in atomic units, or `undefined` when
       * it is unrestricted: an access key's remaining spending limit, such as from Viem's
       * `Actions.accessKey.getRemainingLimit`. It is read for the requested token, which must cover
       * the payment amount, else `prepare` rejects with `Funder.FundingLimitError`, and for each
       * input: a swap's `approve` of the DEX and the DEX's pull of the input each count against
       * that limit, so an input is offered only when it covers twice the swap's maximum input. A
       * failed read of an input skips that input; a failed read of the requested token rejects.
       */
      spendLimit?: SpendLimit | undefined
      /**
       * Reads the payer's balance of a Tempo token, in atomic units. With it, a payer that holds
       * the requested token is not offered a swap, and the payment gets an `available` receipt;
       * otherwise the swap is offered from the first input the payer holds at least the swap's
       * maximum input of (the shortfall plus `maxSlippageBps`), and the payment gets an
       * `acquired` receipt naming it, whose `input.quotedAmount` is that maximum. When no input
       * qualifies, `prepare` rejects before signing with `Funder.NoRouteError`, whose cause holds
       * one refusal per input. A failed read of an input skips that input; a failed read of the
       * requested token rejects. Without it, a `spendLimit` or `maxFundingSpend` that rules out
       * every input disables the swap instead, because the payer may already hold the requested
       * token.
       */
      balance?: TokenBalance | undefined
      /**
       * Return `true` to leave the payment to another settlement the method supports, such as a
       * machine token mppx tries first: auto-swap is disabled for it, and no balance or limit is
       * read. Called before any other read, for every payment the funder would prepare; the
       * requested token is `requirement.asset`.
       */
      defer?: DeferSwap | undefined
    }>

/** Balance of a Tempo token held by one payment's payer, in atomic units. */
export type TokenBalance = (
  input: Readonly<{
    network: string
    token: Address
    /** The account that will sign the payment, when the host supplied it. */
    payer?: string | undefined
  }>,
) => bigint | Promise<bigint>

/** Whether another settlement takes a payment, so the Tempo funder must not swap for it. */
export type DeferSwap = (
  requirement: PaymentRequirement,
  context: Readonly<{ payer?: string | undefined }>,
) => boolean | Promise<boolean>

/** Remaining spendable amount of a Tempo token for one payment's signer. */
export type SpendLimit = (
  input: Readonly<{
    network: string
    token: Address
    /** The account that will sign the payment, when the host supplied it. */
    payer?: string | undefined
  }>,
) => bigint | undefined | Promise<bigint | undefined>

/** mppx Tempo charge context machine-fetch supplies for each Tempo payment. */
export type TempoContext = Readonly<{
  /**
   * `false` disables auto-swap for the payment. Otherwise mppx tries exactly `tokenIn`, in order,
   * with `slippage` in percent, and caps each swap's input at `maxAmountIn` or, without it, at
   * the missing amount plus `slippage`, in the requested token's atomic units, whatever the DEX
   * quotes: every input offered here has the requested token's decimals, so that cap is parity.
   */
  autoSwap:
    | false
    | Readonly<{
        tokenIn: readonly Address[]
        slippage: number
        /** Always `false`: `tokenIn` is an allowlist, never extended with mppx's defaults. */
        fallback: false
        /**
         * Most of the input one swap may spend, in atomic units: parity plus slippage on the
         * shortfall, set when `maxFundingSpend` applies or a `balance` reader measured the
         * shortfall.
         */
        maxAmountIn?: bigint | undefined
      }>
}>

/** A trusted TIP-20 token on one network. */
type TempoToken = Readonly<{
  network: string
  address: Address
  currency: string
  decimals: number
}>

/** Validated auto-swap settings. */
type Settings = Readonly<{
  enabled: boolean
  /** Trusted payment tokens, keyed by network and address. */
  known: ReadonlyMap<string, TempoToken>
  /** Swap inputs in priority order. */
  inputs: readonly TempoToken[]
  readers: Readers
}>

type Readers = Readonly<{
  spendLimit: SpendLimit | undefined
  balance: TokenBalance | undefined
  defer: DeferSwap | undefined
}>

/** Contexts the built-in funder produced, so adapters can merge them outside a host's `compose`. */
const builtIn = new WeakSet<object>()

/** Whether a credential context came from the built-in Tempo funder. */
export function isTempoContext(context: unknown): context is TempoContext {
  return isRecord(context) && builtIn.has(context)
}

function tempoContext(autoSwap: TempoContext['autoSwap']): Readonly<{ context: TempoContext }> {
  const context = Object.freeze({ autoSwap })
  builtIn.add(context)
  return Object.freeze({ context })
}

/** Context that stops mppx from swapping, whatever the method's own auto-swap setting. */
export const autoSwapDisabled: PaymentPreparation<TempoContext> = tempoContext(false)

/**
 * Rejects an auto-swap setting that cannot work under a policy, when the payment wrapper is
 * created rather than at the first payment: a malformed setting, or an explicitly enabled swap
 * under `maxFundingSpend` without a ceiling for any of its inputs, which could then never swap.
 * The default (`undefined`) swaps under `maxFundingSpend` only from inputs with a ceiling.
 */
export function assertAutoSwapPolicy(
  autoSwap: TempoAutoSwap | undefined,
  policy: Readonly<{ maxFundingSpend?: readonly AssetAmount[] | undefined }>,
): void {
  const { enabled, inputs } = settings(autoSwap)
  const { maxFundingSpend } = policy
  if (!enabled || autoSwap === undefined || !Array.isArray(maxFundingSpend)) return
  const covered = new Set(
    maxFundingSpend.filter(isRecord).map((limit) => assetKey(limit as AssetAmount)),
  )
  if (
    !inputs.some((input) => covered.has(assetKey({ network: input.network, asset: input.address })))
  )
    throw new InvalidConfigurationError(
      'maxFundingSpend has no ceiling for any Tempo auto-swap input; add one or set autoSwap: false',
    )
}

/**
 * The funder every mppx entry point adds after the configured ones. It matches only Tempo charges
 * in known tokens, vouches for their `currency` and `decimals` from its configured token list, and
 * supplies auto-swap context from machine-fetch policy immediately before signing, so policy
 * overrides the method's own auto-swap setting. Under `maxFundingSpend`, an input is offered only
 * when its ceiling covers the swap's maximum input, which mppx then enforces as `maxAmountIn`.
 * Sessions, subscriptions, and other intents are declined: no Tempo funding and no trusted metadata.
 */
export function tempoFunder(autoSwap: TempoAutoSwap = true): Funder<TempoContext> {
  const config = settings(autoSwap)
  const find = (network: string, asset: string) => config.known.get(assetKey({ network, asset }))
  return Object.freeze({
    name: 'tempo',
    // Every swap's input is capped by an input's ceiling (`maxAmountIn`, `fallback: false`).
    // mppx's machine-token route ignores that context; the adapter marks it `unboundedFunding`,
    // which planning rejects under any ceiling.
    enforcesFundingSpend: true,
    resolve(requirement) {
      // Only a charge spends just its amount, and mppx reads auto-swap context only for charges:
      // a session's deposit or a subscription's renewals are not bounded by the selected amount,
      // so they get neither Tempo funding nor trusted metadata.
      if (
        requirement.protocol !== 'mpp' ||
        requirement.method !== 'tempo' ||
        requirement.intent !== 'charge'
      )
        return undefined
      const token = find(requirement.network, requirement.asset)
      if (!token) return undefined
      // Currency and decimals come from the configured token, never from the challenge.
      return Object.freeze({
        requirement: Object.freeze({
          ...requirement,
          asset: token.address,
          currency: token.currency,
          decimals: token.decimals,
        }),
        trusted,
      })
    },
    async prepare(requirement, context) {
      const swap = await plan(config, find, requirement, context)
      if (swap.kind === 'disabled') return autoSwapDisabled
      const { network } = requirement
      if (swap.kind === 'available')
        return Object.freeze({
          context: autoSwapDisabled.context,
          funding: availableReceipt(network, swap.requested, requirement.amount),
        })
      const prepared = tempoContext(
        Object.freeze({
          tokenIn: Object.freeze(swap.tokenIn),
          slippage: context.policy.maxSlippageBps / 100,
          fallback: false as const,
          ...(swap.maxAmountIn === undefined ? {} : { maxAmountIn: swap.maxAmountIn }),
        }),
      )
      // Only a measured shortfall proves a swap: name its single input and bound.
      if (swap.shortfall === undefined) return prepared
      return Object.freeze({
        ...prepared,
        funding: acquiredReceipt({
          route,
          input: {
            network,
            asset: swap.tokenIn[0] as Address,
            quotedAmount: swap.maxAmountIn as bigint,
          },
          output: { network, asset: swap.requested, amount: swap.shortfall },
        }),
      })
    },
    async quote(requirement, context) {
      let swap: Plan
      try {
        swap = await plan(config, find, requirement, context, true)
      } catch (error) {
        // A payment no input can fund has no route; anything else, such as a failed read of the
        // requested token or cancellation, rejects the quote.
        if (error instanceof NoRouteError || error instanceof FundingLimitError) return []
        throw error
      }
      if (swap.kind === 'disabled') return []
      if (swap.kind === 'available') return [Object.freeze({ route, maxDebit: Object.freeze([]) })]
      return swap.tokenIn.map(
        (asset): FundingQuote =>
          Object.freeze({
            route,
            maxDebit: Object.freeze([
              Object.freeze({ network: requirement.network, asset, amount: swap.bound }),
            ]),
          }),
      )
    },
  })
}

type Plan =
  | Readonly<{ kind: 'disabled' }>
  | Readonly<{ kind: 'available'; requested: Address }>
  | Readonly<{
      kind: 'swap'
      requested: Address
      tokenIn: readonly Address[]
      /** Most of an input one swap may spend: parity plus slippage on the (maximum) shortfall. */
      bound: bigint
      /** The bound mppx enforces, when it differs from mppx's own deficit-based default. */
      maxAmountIn: bigint | undefined
      /** The measured shortfall, when a `balance` reader proved a swap is needed. */
      shortfall: bigint | undefined
    }>

const disabled: Plan = Object.freeze({ kind: 'disabled' })

/**
 * Decides one payment's swap: disabled, unneeded, or the inputs to offer with their bound. With
 * `all` it keeps every eligible input; otherwise a measured shortfall keeps only the first, so the
 * receipt names the input mppx swaps from.
 */
async function plan(
  config: Settings,
  find: (network: string, asset: string) => TempoToken | undefined,
  requirement: PaymentRequirement,
  { policy, signal, payer }: FundContext | QuoteContext,
  all = false,
): Promise<Plan> {
  signal.throwIfAborted()
  const requested = find(requirement.network, requirement.asset)
  if (!config.enabled || !requested) return disabled
  // mppx caps a swap's input in the requested token's atomic units, independent of the DEX quote.
  // That cap is parity only for an input with the same decimals.
  const inputs = config.inputs.filter(
    (token) =>
      token.network === requested.network &&
      token.address !== requested.address &&
      token.decimals === requested.decimals &&
      (!policy.sameCurrencyOnly || token.currency === requested.currency),
  )
  // With nothing eligible, payment uses the existing balance, and mppx rejects a shortfall.
  if (inputs.length === 0) return disabled
  const { network, amount } = requirement
  const { spendLimit, balance, defer } = config.readers
  const who = payer === undefined ? {} : { payer }
  if (defer) {
    const deferred: unknown = await defer(requirement, who)
    // Cancellation wins over a malformed answer that arrived after it.
    signal.throwIfAborted()
    if (typeof deferred !== 'boolean')
      throw new FundingError('Tempo auto-swap defer must return a boolean')
    if (deferred) return disabled
  }
  // The requested token's own reads fail closed: they decide whether the payment can go at all.
  const [held, paymentLimit] = await Promise.all([
    balance ? readBalance(balance, { network, token: requested.address, ...who }) : undefined,
    spendLimit ? readLimit(spendLimit, { network, token: requested.address, ...who }) : undefined,
  ])
  signal.throwIfAborted()
  if (paymentLimit !== undefined && paymentLimit < amount)
    throw new FundingLimitError(
      {
        network,
        asset: requested.address,
        required: amount,
        limit: paymentLimit,
        setting: 'spendLimit',
      },
      {
        message: `Tempo payment needs ${amount} atomic units of its spending limit; ${paymentLimit} remains`,
      },
    )
  if (held !== undefined && held >= amount)
    return Object.freeze({ kind: 'available', requested: requested.address })
  const shortfall = held === undefined ? undefined : amount - held
  // mppx buys at most the shortfall, so a swap spends at most this of its input, at parity.
  const bound = addSlippage(shortfall ?? amount, policy.maxSlippageBps)
  const ceilings = policy.maxFundingSpend
  // An input in another currency has no exchange rate to bound it by, so it is offered unchecked
  // against the payer's balance and limit: a swap it cannot fund fails in mppx's simulation,
  // before anything is signed.
  const checked = inputs.map((input) => input.currency === requested.currency)
  const reads = await Promise.all(
    inputs.map(async ({ address: token }, index) => {
      if (!checked[index]) return { owned: undefined, limit: undefined }
      const [owned, limit] = await Promise.all([
        balance ? settle(readBalance(balance, { network, token, ...who })) : undefined,
        spendLimit ? settle(readLimit(spendLimit, { network, token, ...who })) : undefined,
      ])
      return { owned, limit }
    }),
  )
  signal.throwIfAborted()
  const eligible: Address[] = []
  const refusals: FundingError[] = []
  // The input's approve and the DEX's pull each count against a spending limit.
  const budget = 2n * bound
  for (const [index, input] of inputs.entries()) {
    const token = input.address
    const { owned, limit } = reads[index] as (typeof reads)[number]
    const ceiling = ceilings && ceilingOf(ceilings, network, token)
    if (ceiling !== undefined && ceiling < bound)
      refusals.push(
        new FundingLimitError(
          { network, asset: token, required: bound, limit: ceiling },
          {
            message: `Tempo auto-swap from ${token} needs up to ${bound} atomic units; maxFundingSpend allows ${ceiling}`,
          },
        ),
      )
    else if (owned?.status === 'failed' || limit?.status === 'failed')
      refusals.push(
        new FundingError(`Tempo auto-swap could not read the payer's ${token}`, {
          cause: owned?.status === 'failed' ? owned.error : (limit as Failed).error,
        }),
      )
    // Stryker disable next-line ConditionalExpression: undefined < bigint is false, so the guard only narrows
    else if (owned !== undefined && owned.value < bound)
      refusals.push(
        new SourceBalanceError(
          { network, asset: token, required: bound, held: owned.value },
          {
            message: `Tempo auto-swap from ${token} needs up to ${bound} atomic units; the payer holds ${owned.value}`,
          },
        ),
      )
    // An unrestricted input, with no limit, always fits.
    else if (limit !== undefined && (limit.value ?? budget) < budget)
      refusals.push(
        new FundingLimitError(
          {
            network,
            asset: token,
            required: budget,
            limit: limit.value as bigint,
            setting: 'spendLimit',
          },
          {
            message: `Tempo auto-swap from ${token} needs ${budget} atomic units of its spending limit; ${limit.value} remains`,
          },
        ),
      )
    else eligible.push(token)
  }
  if (eligible.length > 0)
    return Object.freeze({
      kind: 'swap',
      requested: requested.address,
      tokenIn: shortfall === undefined || all ? eligible : eligible.slice(0, 1),
      bound,
      // mppx's own default is this bound on its measured deficit, which is tighter than `bound`
      // when the shortfall is unknown; set it explicitly only when it is needed or exact.
      maxAmountIn: ceilings || shortfall !== undefined ? bound : undefined,
      shortfall,
    })
  // Without a balance reader the payer may already hold the requested token: pay from it.
  if (!balance) return disabled
  throw new NoRouteError(
    `No Tempo auto-swap input can fund ${amount} atomic units of ${requested.address}`,
    { cause: failureCause(refusals, 'Tempo auto-swap input refusals') },
  )
}

type Failed = Readonly<{ status: 'failed'; error: unknown }>

/** Errors for a malformed reader answer, a configuration error that {@link settle} rethrows. */
const malformedAnswers = new WeakSet<object>()

function malformed(message: string): FundingError {
  const error = new FundingError(message)
  malformedAnswers.add(error)
  return error
}

/**
 * A swap input's read: a malformed answer is a configuration error and rejects, while a failed
 * read only rules the input out.
 */
async function settle<value>(
  read: Promise<value>,
): Promise<Readonly<{ status: 'read'; value: value }> | Failed> {
  try {
    return { status: 'read', value: await read }
  } catch (error) {
    if (malformedAnswers.has(error as object)) throw error
    return { status: 'failed', error }
  }
}

/** The `maxFundingSpend` ceiling for one input; an asset with no entry may not be debited. */
function ceilingOf(ceilings: readonly AssetAmount[], network: string, asset: Address): bigint {
  const key = assetKey({ network, asset })
  return ceilings.find((limit) => assetKey(limit) === key)?.amount ?? 0n
}

async function readBalance(
  balance: TokenBalance,
  input: Parameters<TokenBalance>[0],
): Promise<bigint> {
  const held: unknown = await balance(input)
  if (typeof held !== 'bigint' || held < 0n)
    throw malformed('Tempo auto-swap balance must return a non-negative bigint')
  return held
}

async function readLimit(
  spendLimit: SpendLimit,
  input: Parameters<SpendLimit>[0],
): Promise<bigint | undefined> {
  const limit: unknown = await spendLimit(input)
  if (limit !== undefined && (typeof limit !== 'bigint' || limit < 0n))
    throw malformed('Tempo auto-swap spendLimit must return a non-negative bigint or undefined')
  return limit as bigint | undefined
}

/** Validates an auto-swap setting into trusted tokens, swap inputs, and readers. */
function settings(autoSwap: TempoAutoSwap | undefined): Settings {
  if (autoSwap !== undefined && typeof autoSwap !== 'boolean' && !isRecord(autoSwap))
    throw new InvalidConfigurationError('autoSwap must be a boolean or an options object')
  // A boolean has no options, so this reads the configured ones or undefined.
  const {
    tokens: configured,
    only,
    spendLimit,
    balance,
    defer,
  } = (autoSwap ?? {}) as Exclude<TempoAutoSwap, boolean>
  if (configured !== undefined && !Array.isArray(configured))
    throw new InvalidConfigurationError('autoSwap tokens must be an array')
  if (only !== undefined && typeof only !== 'boolean')
    throw new InvalidConfigurationError('autoSwap only must be a boolean')
  if (only && !configured?.length)
    throw new InvalidConfigurationError('autoSwap only needs at least one token')
  for (const [name, reader] of Object.entries({ spendLimit, balance, defer }))
    if (reader !== undefined && typeof reader !== 'function')
      throw new InvalidConfigurationError(`autoSwap ${name} must be a function`)
  const own = tip20Tokens(configured ?? [], true)
  const defaults = tip20Tokens(defaultTokens, false)
  // Earlier declarations win, so a configured token overrides a default at the same address.
  const known = new Map<string, TempoToken>()
  for (const token of [...own, ...defaults]) {
    const key = assetKey({ network: token.network, asset: token.address })
    if (!known.has(key)) known.set(key, token)
  }
  const swappable = only
    ? new Set(own.map(({ network, address }) => assetKey({ network, asset: address })))
    : undefined
  return Object.freeze({
    enabled: autoSwap !== false,
    known,
    inputs: Object.freeze(
      [...known.entries()]
        .filter(([key]) => !swappable || swappable.has(key))
        .map(([, token]) => token),
    ),
    readers: Object.freeze({ spendLimit, balance, defer }),
  })
}

/**
 * Each token's TIP-20 addresses, in order. Addresses on other chains are skipped; a configured
 * token with none is rejected rather than silently ignored.
 */
function tip20Tokens(tokens: readonly Token[], configured: boolean): TempoToken[] {
  const found: TempoToken[] = []
  for (const token of tokens) {
    // Viem tokens are callable, so check the fields rather than the token's type.
    if (!isRecord((token as Partial<Token> | null | undefined)?.addresses))
      throw new InvalidConfigurationError('autoSwap tokens must be Viem tokens')
    const { currency, decimals } = token
    if (typeof currency !== 'string' || !currency.trim())
      throw new InvalidConfigurationError('autoSwap tokens must declare a currency')
    if (!isTokenDecimals(decimals))
      throw new InvalidConfigurationError(
        'autoSwap token decimals must be an integer from 0 to 255',
      )
    let onTempo = false
    for (const [chainId, address] of Object.entries(token.addresses)) {
      const network = `eip155:${chainId}`
      if (!isEvmNetwork(network) || !Number.isSafeInteger(Number(chainId)))
        throw new InvalidConfigurationError(
          'autoSwap token chain IDs must be positive safe integers',
        )
      if (!isEvmAddress(address))
        throw new InvalidConfigurationError('autoSwap token addresses must be EVM addresses')
      if (!address.toLowerCase().startsWith(tip20Prefix)) continue
      onTempo = true
      found.push(
        Object.freeze({
          network,
          address: getAddress(address),
          currency: currency.toUpperCase(),
          decimals,
        }),
      )
    }
    if (configured && !onTempo)
      throw new InvalidConfigurationError(
        `autoSwap token ${String((token as { symbol?: unknown }).symbol ?? currency)} has no TIP-20 address on a Tempo chain`,
      )
  }
  return found
}
