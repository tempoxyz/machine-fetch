import { type Address, getAddress } from 'viem'
import { pathusd, type Token, usdce } from 'viem/tokens'
import { FundingError, InvalidConfigurationError } from '../core/errors.js'
import { addSlippage } from '../core/policy.js'
import {
  assetKey,
  isEvmAddress,
  isEvmNetwork,
  isRecord,
  isTokenDecimals,
} from '../core/validate.js'
import type { Funder, PaymentPreparation } from '../interfaces/funder.js'

/** Tokens trusted and swapped from on every Tempo chain Viem lists them for. */
const defaultTokens: readonly Token[] = [pathusd, usdce]

/** Currency of the inputs Mppx appends to every auto-swap list (pathUSD and USDC). */
const mppxDefaultInputCurrency = 'USD'

/**
 * Tempo auto-swap settings for Mppx payments. `false` never swaps; `true` swaps from pathUSD and
 * USDC; `{ tokens }` also trusts and swaps from the given Viem tokens, first and in order.
 */
export type TempoAutoSwap =
  | boolean
  | Readonly<{
      /**
       * Viem tokens to swap from first, in order, on each chain in their `addresses`. They are also
       * trusted payment tokens: a Tempo payment in one resolves the token's `currency` and
       * `decimals`, which a currency `maxPayment` needs. Each must declare a `currency`. Mppx
       * appends pathUSD and USDC to every swap list, so this sets priority and is not an allowlist.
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
    }>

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
   * own pathUSD and USDC defaults, with `slippage` in percent.
   */
  autoSwap:
    | false
    | Readonly<{
        tokenIn: readonly Address[]
        slippage: number
        /** `false` makes `tokenIn` an allowlist; set only when a `spendLimit` filtered it. */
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
 * The funder every Mppx entry point adds after the configured ones. It trusts metadata only for
 * known tokens, and supplies auto-swap context from machine-fetch policy immediately before
 * signing, so policy overrides the method's own auto-swap setting.
 */
export function tempoFunder(autoSwap: TempoAutoSwap = true): Funder<TempoContext> {
  if (typeof autoSwap !== 'boolean' && !isRecord(autoSwap))
    throw new InvalidConfigurationError('autoSwap must be a boolean or an options object')
  // A boolean has no `tokens` or `spendLimit`, so this reads the configured ones or undefined.
  const { tokens: configured, spendLimit } = autoSwap as Exclude<TempoAutoSwap, boolean>
  if (configured !== undefined && !Array.isArray(configured))
    throw new InvalidConfigurationError('autoSwap tokens must be an array')
  if (spendLimit !== undefined && typeof spendLimit !== 'function')
    throw new InvalidConfigurationError('autoSwap spendLimit must be a function')
  const known = trustedTokens([...(configured ?? []), ...defaultTokens])
  const find = (network: string, asset: string) => known.get(assetKey({ network, asset }))
  return Object.freeze({
    name: 'tempo',
    // With `maxFundingSpend` set, `prepare` rejects unless auto-swap is off, so its context funds
    // nothing. Mppx's machine-token route ignores that context; the adapter marks it
    // `unboundedFunding`, which planning rejects under any ceiling.
    enforcesFundingSpend: true,
    resolve(requirement) {
      const token = find(requirement.network, requirement.asset)
      if (requirement.protocol !== 'mpp' || requirement.method !== 'tempo' || !token)
        return undefined
      return Object.freeze({
        ...requirement,
        asset: token.address,
        currency: token.currency,
        decimals: token.decimals,
      })
    },
    prepare(requirement, { policy, signal, payer }) {
      signal.throwIfAborted()
      if (policy.maxFundingSpend !== undefined) {
        // Mppx cannot cap an auto-swap's input, so a ceiling cannot bound it. Fail loudly rather
        // than silently turning swaps off.
        if (autoSwap !== false)
          throw new InvalidConfigurationError(
            'Tempo auto-swap cannot enforce maxFundingSpend; set autoSwap: false or remove maxFundingSpend',
          )
      }
      if (autoSwap === false) return autoSwapDisabled
      const requested = find(requirement.network, requirement.asset) as TempoToken
      const tokenIn = [...known.values()]
        .filter(
          (token) =>
            token.network === requested.network &&
            token.address !== requested.address &&
            (!policy.sameCurrencyOnly || token.currency === requested.currency),
        )
        .map((token) => token.address)
      // Mppx appends its USD default inputs to any list, so a swap into another currency under
      // `sameCurrencyOnly` cannot be enforced. Disable swapping then, and when nothing is eligible:
      // payment uses the existing balance, and Mppx rejects a shortfall.
      if (
        tokenIn.length === 0 ||
        (policy.sameCurrencyOnly && requested.currency !== mppxDefaultInputCurrency)
      )
        return autoSwapDisabled
      const slippage = policy.maxSlippageBps / 100
      if (!spendLimit)
        return tempoContext(Object.freeze({ tokenIn: Object.freeze(tokenIn), slippage }))
      // The approve and the DEX's pull each spend up to the maximum input.
      const budget = 2n * addSlippage(requirement.amount, policy.maxSlippageBps)
      return spendable(spendLimit, tokenIn, budget, { network: requested.network, payer }).then(
        (eligible) => {
          signal.throwIfAborted()
          return eligible.length === 0
            ? autoSwapDisabled
            : tempoContext(
                Object.freeze({ tokenIn: Object.freeze(eligible), slippage, fallback: false }),
              )
        },
      )
    },
  })
}

/** The inputs, in order, whose remaining spend covers `budget`; read concurrently. */
async function spendable(
  spendLimit: SpendLimit,
  tokens: readonly Address[],
  budget: bigint,
  { network, payer }: Readonly<{ network: string; payer: string | undefined }>,
): Promise<Address[]> {
  const limits = await Promise.all(
    tokens.map((token) =>
      spendLimit({ network, token, ...(payer === undefined ? {} : { payer }) }),
    ),
  )
  return tokens.filter((_token, index) => {
    const limit: unknown = limits[index]
    if (limit === undefined) return true
    if (typeof limit !== 'bigint' || limit < 0n)
      throw new FundingError(
        'Tempo auto-swap spendLimit must return a non-negative bigint or undefined',
      )
    return limit >= budget
  })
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
