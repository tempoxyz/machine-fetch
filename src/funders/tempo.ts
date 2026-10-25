import { type Address, getAddress } from 'viem'
import { pathusd, type Token, usdce } from 'viem/tokens'
import { failureCause } from '../core/concurrent.js'
import {
  FundingError,
  FundingLimitError,
  InvalidConfigurationError,
  NoRouteError,
  SourceBalanceError,
} from '../core/errors.js'
import { addSlippage } from '../core/policy.js'
import { availableReceipt } from '../core/receipt.js'
import {
  assetKey,
  isEvmAddress,
  isEvmNetwork,
  isRecord,
  isTokenDecimals,
} from '../core/validate.js'
import type { Funder, PaymentPreparation } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'

/** Tokens trusted and swapped from on every Tempo chain Viem lists them for. */
const defaultTokens: readonly Token[] = [pathusd, usdce]

/** Currency of the inputs Mppx appends to every auto-swap list (pathUSD, USDC, and OUSD). */
const mppxDefaultInputCurrency = 'USD'

/** Decimals of the inputs Mppx appends to every auto-swap list; every TIP-20 token has six. */
const mppxDefaultInputDecimals = 6

/** Fields the funder vouches for: both come from its configured token list, never the server. */
const trusted = Object.freeze(['currency', 'decimals'] as const)

/**
 * Tempo auto-swap settings for Mppx charges. `false` never swaps; `true` swaps from Mppx's default
 * inputs (pathUSD, USDC, and OUSD); `{ tokens }` also trusts and swaps from the given Viem tokens,
 * first and in order. Only inputs with the requested token's decimals are offered, so Mppx's
 * parity bound on each swap's input holds in every input's units.
 */
export type TempoAutoSwap =
  | boolean
  | Readonly<{
      /**
       * Viem tokens to swap from first, in order, on each chain in their `addresses`. They are also
       * trusted payment tokens: a Tempo payment in one resolves the token's `currency` and
       * `decimals`, which a currency `maxPayment` needs. Each must declare a `currency`. Mppx
       * appends its default inputs to every swap list, so this sets priority and is not an
       * allowlist, unless the requested token's decimals differ from those defaults' six.
       * @default []
       */
      tokens?: readonly Token[] | undefined
      /**
       * Reads how much of an input token the signer may still spend, in atomic units, or
       * `undefined` when it is unrestricted: an access key's remaining spending limit, such as
       * from Viem's `Actions.accessKey.getRemainingLimit`. A swap's `approve` of the DEX and the
       * DEX's pull of the input each count against that limit, so an input is offered only when it
       * covers twice the swap's maximum input, the payment amount plus `maxSlippageBps`. A key with
       * less passes a single-spend check and then reverts in simulation. With this set, the
       * context asks Mppx to swap only from the inputs offered (`fallback: false`, Mppx 0.13.6 and
       * later), and auto-swap is disabled when none qualifies.
       */
      spendLimit?: SpendLimit | undefined
      /**
       * Reads the payer's balance of a Tempo token, in atomic units. With it, a payer that holds
       * the requested token is not offered a swap, and the payment gets an `available` receipt;
       * otherwise only inputs it holds at least the swap's maximum input of, the payment amount
       * plus `maxSlippageBps`, are offered (`fallback: false`). When no input qualifies, `prepare`
       * rejects before signing with `Funder.NoRouteError`, whose cause holds one refusal per
       * input: `Funder.SourceBalanceError` when the payer holds too little, else
       * `Funder.FundingLimitError` with `setting: 'spendLimit'` when `spendLimit` is too low.
       * Without it, a `spendLimit` that rules out every input disables the swap instead, because
       * the payer may already hold the requested token.
       */
      balance?: TokenBalance | undefined
      /**
       * Return `true` to leave the payment to another settlement the method supports, such as a
       * machine token Mppx tries first: auto-swap is disabled for it, and no balance or limit is
       * read. Called before any other read, for every payment the funder would prepare.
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

/** Mppx Tempo charge context machine-fetch supplies for each Tempo payment. */
export type TempoContext = Readonly<{
  /**
   * `false` disables auto-swap for the payment. Otherwise Mppx tries `tokenIn` in order, then its
   * own default inputs, with `slippage` in percent. Mppx 0.13.6 and later cap each swap's input at
   * the missing amount plus `slippage`, in the requested token's atomic units, whatever the DEX
   * quotes: every input offered here has the requested token's decimals, so that cap is parity.
   */
  autoSwap:
    | false
    | Readonly<{
        tokenIn: readonly Address[]
        slippage: number
        /**
         * `false` makes `tokenIn` an allowlist; set when a `balance` or `spendLimit` filtered it,
         * or when Mppx's six-decimal defaults would not be bounded at parity.
         */
        fallback?: false | undefined
      }>
}>

/** A trusted TIP-20 token on one network. */
type TempoToken = Readonly<{
  network: string
  address: Address
  currency: string
  decimals: number
}>

/** Contexts the built-in funder produced, so adapters can merge them outside a host's `compose`. */
const builtIn = new WeakSet<object>()

/** Whether a credential context came from the built-in Tempo funder. */
export function isTempoContext(context: unknown): context is TempoContext {
  return isRecord(context) && builtIn.has(context)
}

function tempoContext(autoSwap: TempoContext['autoSwap']): PaymentPreparation<TempoContext> {
  const context = Object.freeze({ autoSwap })
  builtIn.add(context)
  return Object.freeze({ context })
}

/** Context that stops Mppx from swapping, whatever the method's own auto-swap setting. */
export const autoSwapDisabled: PaymentPreparation<TempoContext> = tempoContext(false)

/**
 * The funder every Mppx entry point adds after the configured ones. It matches only Tempo charges
 * in known tokens, vouches for their `currency` and `decimals` from its configured token list, and
 * supplies auto-swap context from machine-fetch policy immediately before signing, so policy
 * overrides the method's own auto-swap setting. Sessions, subscriptions, and other intents are
 * declined: no Tempo funding and no trusted metadata.
 */
export function tempoFunder(autoSwap: TempoAutoSwap = true): Funder<TempoContext> {
  if (typeof autoSwap !== 'boolean' && !isRecord(autoSwap))
    throw new InvalidConfigurationError('autoSwap must be a boolean or an options object')
  // A boolean has no options, so this reads the configured ones or undefined.
  const {
    tokens: configured,
    spendLimit,
    balance,
    defer,
  } = autoSwap as Exclude<TempoAutoSwap, boolean>
  if (configured !== undefined && !Array.isArray(configured))
    throw new InvalidConfigurationError('autoSwap tokens must be an array')
  for (const [name, reader] of Object.entries({ spendLimit, balance, defer }))
    if (reader !== undefined && typeof reader !== 'function')
      throw new InvalidConfigurationError(`autoSwap ${name} must be a function`)
  const readers = { spendLimit, balance, defer }
  const known = trustedTokens([...(configured ?? []), ...defaultTokens])
  const find = (network: string, asset: string) => known.get(assetKey({ network, asset }))
  return Object.freeze({
    name: 'tempo',
    // With `maxFundingSpend` set, `prepare` rejects unless auto-swap is off, so its context funds
    // nothing. Mppx's machine-token route ignores that context; the adapter marks it
    // `unboundedFunding`, which planning rejects under any ceiling.
    enforcesFundingSpend: true,
    resolve(requirement) {
      // Only a charge spends just its amount, and Mppx reads auto-swap context only for charges:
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
    prepare(requirement, { policy, signal, payer }) {
      signal.throwIfAborted()
      if (policy.maxFundingSpend !== undefined) {
        // The context carries no per-asset ceiling for Mppx's swap, so a ceiling cannot bound it.
        // Fail loudly rather than silently turning swaps off.
        if (autoSwap !== false)
          throw new InvalidConfigurationError(
            'Tempo auto-swap cannot enforce maxFundingSpend; set autoSwap: false or remove maxFundingSpend',
          )
      }
      if (autoSwap === false) return autoSwapDisabled
      const requested = find(requirement.network, requirement.asset) as TempoToken
      // Mppx caps a swap's input at the missing amount plus slippage in the requested token's
      // atomic units, independent of the DEX quote. That cap is parity only for an input with the
      // same decimals; with fewer, a skewed book could take more than parity allows.
      const inputs = [...known.values()].filter(
        (token) =>
          token.network === requested.network &&
          token.address !== requested.address &&
          token.decimals === requested.decimals &&
          (!policy.sameCurrencyOnly || token.currency === requested.currency),
      )
      const tokenIn = inputs.map((token) => token.address)
      // Mppx appends its USD default inputs to any list, so a swap into another currency under
      // `sameCurrencyOnly` cannot be enforced. Disable swapping then, and when nothing is eligible:
      // payment uses the existing balance, and Mppx rejects a shortfall.
      if (
        tokenIn.length === 0 ||
        (policy.sameCurrencyOnly && requested.currency !== mppxDefaultInputCurrency)
      )
        return autoSwapDisabled
      const slippage = policy.maxSlippageBps / 100
      // Mppx's own six-decimal inputs are bounded at parity only into a six-decimal token.
      const allowlist = requested.decimals !== mppxDefaultInputDecimals
      if (!spendLimit && !balance && !defer)
        return tempoContext(
          Object.freeze({
            tokenIn: Object.freeze(tokenIn),
            slippage,
            ...(allowlist ? { fallback: false as const } : {}),
          }),
        )
      return guardedSwap(readers, {
        requirement,
        requested,
        inputs,
        maxSlippageBps: policy.maxSlippageBps,
        allowlist,
        signal,
        payer,
      })
    },
  })
}

type Readers = Readonly<{
  spendLimit: SpendLimit | undefined
  balance: TokenBalance | undefined
  defer: DeferSwap | undefined
}>

/**
 * Auto-swap context after the configured readers: deferred, unneeded, limited to the inputs the
 * payer holds and may spend, or refused with why each input was skipped.
 */
async function guardedSwap(
  { spendLimit, balance, defer }: Readers,
  swap: Readonly<{
    requirement: PaymentRequirement
    requested: TempoToken
    inputs: readonly TempoToken[]
    maxSlippageBps: number
    /** Whether `tokenIn` must be an allowlist even when no reader filtered it. */
    allowlist: boolean
    signal: AbortSignal
    payer: string | undefined
  }>,
): Promise<PaymentPreparation<TempoContext>> {
  const { requirement, signal, payer } = swap
  const { network } = requirement
  const who = payer === undefined ? {} : { payer }
  if (defer) {
    const deferred: unknown = await defer(requirement, who)
    // Cancellation wins over a malformed answer that arrived after it.
    signal.throwIfAborted()
    if (typeof deferred !== 'boolean')
      throw new FundingError('Tempo auto-swap defer must return a boolean')
    if (deferred) return autoSwapDisabled
  }
  const held = (token: Address) => readBalance(balance as TokenBalance, { network, token, ...who })
  const { requested } = swap
  if (balance && (await held(requested.address)) >= requirement.amount) {
    signal.throwIfAborted()
    return Object.freeze({
      context: autoSwapDisabled.context,
      funding: availableReceipt(network, requested.address, requirement.amount),
    })
  }
  // Mppx buys at most the whole payment amount, so the swap spends at most this of its input, at
  // parity: every input has the requested token's decimals.
  const maxAmountIn = addSlippage(requirement.amount, swap.maxSlippageBps)
  // An input in another currency has no exchange rate to bound it by, so it is offered unchecked:
  // a swap it cannot fund fails in Mppx's simulation, before anything is signed.
  const checked = swap.inputs.map((input) => input.currency === requested.currency)
  const [balances, limits] = await Promise.all([
    Promise.all(
      swap.inputs.map(({ address }, index) =>
        balance && checked[index] ? held(address) : undefined,
      ),
    ),
    Promise.all(
      swap.inputs.map(({ address: token }, index) =>
        spendLimit && checked[index]
          ? readLimit(spendLimit, { network, token, ...who })
          : undefined,
      ),
    ),
  ])
  signal.throwIfAborted()
  const eligible: Address[] = []
  const refusals: FundingError[] = []
  for (const [index, input] of swap.inputs.entries()) {
    const token = input.address
    // The input's approve and the DEX's pull each count against a spending limit.
    const budget = 2n * maxAmountIn
    const owned = balances[index]
    const limit = limits[index]
    // Stryker disable next-line ConditionalExpression: undefined < bigint is false, so the guard only narrows
    if (owned !== undefined && owned < maxAmountIn)
      refusals.push(
        new SourceBalanceError(
          { network, asset: token, required: maxAmountIn, held: owned },
          {
            message: `Tempo auto-swap from ${token} needs up to ${maxAmountIn} atomic units; the payer holds ${owned}`,
          },
        ),
      )
    // An unrestricted input, with no limit, always fits.
    else if ((limit ?? budget) < budget)
      refusals.push(
        new FundingLimitError(
          {
            network,
            asset: token,
            required: budget,
            limit: limit as bigint,
            setting: 'spendLimit',
          },
          {
            message: `Tempo auto-swap from ${token} needs ${budget} atomic units of its spending limit; ${limit} remains`,
          },
        ),
      )
    else eligible.push(token)
  }
  if (eligible.length > 0)
    return tempoContext(
      Object.freeze({
        tokenIn: Object.freeze(eligible),
        slippage: swap.maxSlippageBps / 100,
        // Filtered inputs are an allowlist; Mppx would otherwise append its own defaults.
        ...(spendLimit || balance || swap.allowlist ? { fallback: false as const } : {}),
      }),
    )
  // Without a balance reader the payer may already hold the requested token: pay from it.
  if (!balance) return autoSwapDisabled
  throw new NoRouteError(
    `No Tempo auto-swap input can fund ${requirement.amount} atomic units of ${requested.address}`,
    { cause: failureCause(refusals, 'Tempo auto-swap input refusals') },
  )
}

async function readBalance(
  balance: TokenBalance,
  input: Parameters<TokenBalance>[0],
): Promise<bigint> {
  const held: unknown = await balance(input)
  if (typeof held !== 'bigint' || held < 0n)
    throw new FundingError('Tempo auto-swap balance must return a non-negative bigint')
  return held
}

async function readLimit(
  spendLimit: SpendLimit,
  input: Parameters<SpendLimit>[0],
): Promise<bigint | undefined> {
  const limit: unknown = await spendLimit(input)
  if (limit !== undefined && (typeof limit !== 'bigint' || limit < 0n))
    throw new FundingError(
      'Tempo auto-swap spendLimit must return a non-negative bigint or undefined',
    )
  return limit as bigint | undefined
}

/** Trusted tokens keyed by network and address, in priority order; earlier tokens win. */
function trustedTokens(tokens: readonly Token[]): ReadonlyMap<string, TempoToken> {
  const trusted = new Map<string, TempoToken>()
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
    for (const [chainId, address] of Object.entries(token.addresses)) {
      const network = `eip155:${chainId}`
      if (!isEvmNetwork(network) || !Number.isSafeInteger(Number(chainId)))
        throw new InvalidConfigurationError(
          'autoSwap token chain IDs must be positive safe integers',
        )
      if (!isEvmAddress(address))
        throw new InvalidConfigurationError('autoSwap token addresses must be EVM addresses')
      const entry = Object.freeze({
        network,
        address: getAddress(address),
        currency: currency.toUpperCase(),
        decimals,
      })
      const key = assetKey({ network, asset: entry.address })
      if (!trusted.has(key)) trusted.set(key, entry)
    }
  }
  return trusted
}
