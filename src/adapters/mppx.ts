import { type Challenge, Credential } from 'mppx'
import { Mppx, type Transport } from 'mppx/client'
import { Types as X402 } from 'mppx/x402'
import { InvalidConfigurationError } from '../core/errors.js'
import { immutableSnapshot } from '../core/immutable.js'
import { assertAdapterOptions } from '../core/options.js'
import { createPaymentLifecycle } from '../core/prepare.js'
import { neverAborted } from '../core/time.js'
import { assertOperationId, assertPayer, isPayer, isRecord } from '../core/validate.js'
import {
  assertAutoSwapPolicy,
  autoSwapDisabled,
  isTempoContext,
  type TempoAutoSwap,
  type TempoContext,
  tempoFunder,
} from '../funders/tempo.js'
import type { FundingReceipt } from '../interfaces/funder.js'
import type {
  MachineFetchOptions,
  PaymentClient,
  PaymentRequirement,
} from '../interfaces/payment.js'
import {
  invalidPayment,
  isMppxWrapper,
  parseAtomicAmount,
  parseNetwork,
  signingError,
  x402PaymentRequirement,
} from './shared.js'

/** mppx CLI payment-extension contract, also usable by hosts that drive mppx directly. */
export interface MppxExtension {
  /** Resolves, checks policy for, and funds the challenge before the host signs it. */
  readonly preparePayment: (
    context: Readonly<{
      challenge: Challenge.Challenge
      credentialContext?: unknown
      signal?: AbortSignal | undefined
      /**
       * Caller-chosen operation ID. Persist it before calling so funding interrupted by a crash
       * can be recovered; use one ID per payment.
       * @default crypto.randomUUID()
       */
      operationId?: string | undefined
      /**
       * Account that will sign the credential; funders reject delivering funds to another. Defaults
       * to the extension's configured `payer` and must match it when both are set.
       */
      payer?: string | undefined
    }>,
  ) => MppxPreparation | undefined | Promise<MppxPreparation | undefined>
}

/** Credential context for mppx and, when a funder reported it, the funding evidence. */
export type MppxPreparation = Readonly<{
  /** Replaces the method-specific context supplied to credential creation. */
  credentialContext?: unknown
  /** Funding evidence from the funder; not proof of payment settlement. */
  funding?: FundingReceipt | undefined
}>

/** Tempo auto-swap setting shared by every mppx entry point. */
export type MppxAutoSwapOptions = Readonly<{
  /**
   * Swaps into the requested Tempo stablecoin atomically with a charge, through mppx and the
   * Tempo Stablecoin DEX, under machine-fetch's `maxSlippageBps` and `sameCurrencyOnly`. `false`
   * never swaps; `{ tokens }` adds Viem tokens to trust and swap from first, and
   * `{ tokens, only: true }` swaps from those tokens alone. Machine-fetch supplies this per
   * payment, so it overrides the Tempo method's own `autoSwap`, and mppx swaps only from the
   * inputs it offers (`fallback: false`). Each swap's input is capped at the shortfall (the whole
   * amount when no `balance` reader measured it) plus `maxSlippageBps`, at parity, whatever the
   * DEX quotes: machine-fetch passes that cap as `maxAmountIn` under `maxFundingSpend` or a
   * measured shortfall, and mppx applies the same cap to its own deficit otherwise.
   * `maxFundingSpend` is enforced: an input is offered only when its ceiling covers that cap.
   * @default true
   */
  autoSwap?: TempoAutoSwap | undefined
}>

/** Machine-fetch options accepted by {@link mppxExtension}; funders may return any mppx context. */
export type MppxExtensionOptions = Readonly<
  MachineFetchOptions<unknown> &
    MppxAutoSwapOptions & {
      /** Combines existing method context with context returned by a funder. */
      compose?: ((current: unknown, prepared: unknown) => unknown) | undefined
    }
>

/** Public mppx client accepted by `MppxFetch.client`. */
export type MppxClient<
  methods extends Mppx.Methods = Mppx.Methods,
  transport extends Transport.AnyTransport = Transport.Transport,
> = Readonly<{
  methods: methods
  rawFetch: Mppx.Mppx<readonly [], transport>['rawFetch']
  transport: transport
}>

/**
 * mppx create-time settings that an existing client does not expose: `identity` (`attestation`
 * before mppx 0.16), `acceptPaymentPolicy`, `maxPaymentRetries`, `orderChallenges`, and `paymentPreferences`.
 */
export type FromMppxOptions<
  methods extends Mppx.Methods = Mppx.Methods,
  transport extends Transport.AnyTransport = Transport.Transport,
> = Readonly<
  Omit<
    Mppx.create.Config<methods, transport>,
    'fetch' | 'methods' | 'onChallenge' | 'polyfill' | 'transport'
  > &
    MppxAutoSwapOptions
>

/**
 * Adapts an existing mppx client, reusing its methods, transport, and raw fetch. mppx does not
 * expose its other create-time settings, so supply `identity` (`attestation` before mppx 0.16), `acceptPaymentPolicy`,
 * `maxPaymentRetries`, `orderChallenges`, and `paymentPreferences` again in `options`; omitted
 * settings take mppx's defaults for an unpolyfilled client, so `acceptPaymentPolicy` defaults to
 * `'always'`. The client's `onChallenge` and event handlers are not used.
 */
export function fromMppx<
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport,
>(
  client: MppxClient<methods, transport>,
  options: FromMppxOptions<methods, transport> = {},
): PaymentClient<unknown> {
  assertAdapterOptions(options, 'MppxFetch.client')
  assertNotPolyfilled(client.rawFetch)
  return createMppxPayment({
    methods: client.methods,
    transport: client.transport,
    fetch: client.rawFetch,
    ...options,
    rejectPolyfill: true,
  })
}

/**
 * Rejects an adapted client while any mppx wrapper, such as the polyfill `Mppx.create` installs by
 * default, replaces `globalThis.fetch` or is the client's raw transport: it would pay without
 * machine-fetch's limits.
 */
function assertNotPolyfilled(rawFetch: unknown): void {
  if (isMppxWrapper(globalThis.fetch))
    throw new InvalidConfigurationError(
      'globalThis.fetch is an Mppx payment wrapper that bypasses machine-fetch policy; create the Mppx client with polyfill: false or call Mppx.restore()',
    )
  if (isMppxWrapper(rawFetch))
    throw new InvalidConfigurationError('The Mppx client raw fetch must not be a payment wrapper')
}

/**
 * An extension preparation whose settlement waits for the caller: an error fails it, unless
 * `sent` says the payment may have been sent, which settles it as paid.
 */
type DeferredPreparation = (context: Parameters<MppxExtension['preparePayment']>[0]) => Promise<
  Readonly<{
    prepared: MppxPreparation | undefined
    settle: (error?: unknown, sent?: boolean) => void
  }>
>

/** Extensions made by {@link mppxExtension}, which settle after signing in {@link mppxCreateCredential}. */
const deferred = new WeakMap<MppxExtension, DeferredPreparation>()

/**
 * Creates an mppx CLI extension backed by machine-fetch policy and funders. Each payment uses the
 * host's operation ID, or a random one, and the host's signal, when it supplies one. The host
 * signs and sends the credential, so a payment counts as settled (its authorization commits) once
 * `preparePayment` returns, and `onPaymentComplete` never fires.
 */
export function mppxExtension(options: MppxExtensionOptions = {}): MppxExtension {
  const { autoSwap, compose, payer: configuredPayer, ...machineFetchOptions } = options
  if (configuredPayer !== undefined) assertPayer(configuredPayer)
  assertAutoSwapPolicy(autoSwap, machineFetchOptions)
  const lifecycle = createPaymentLifecycle({
    ...machineFetchOptions,
    funders: [...(machineFetchOptions.funders ?? []), tempoFunder(autoSwap)],
  })
  // `prepared` is never undefined: an undefined context counts as none.
  const combine = (current: unknown, prepared: unknown): unknown => {
    if (current === undefined) return prepared
    if (compose) return compose(current, prepared)
    if (isRecord(current) && isRecord(prepared)) return Object.freeze({ ...current, ...prepared })
    throw new InvalidConfigurationError(
      'Cannot combine non-object Mppx credential contexts. Provide compose.',
      {},
    )
  }
  const prepare: DeferredPreparation = async ({
    operationId = crypto.randomUUID(),
    challenge,
    credentialContext,
    payer: requestPayer,
    signal,
  }) => {
    assertOperationId(operationId)
    if (requestPayer !== undefined) assertPayer(requestPayer)
    if (configuredPayer !== undefined && !isPayer(requestPayer, configuredPayer))
      throw new InvalidConfigurationError('Payment payer differs from the configured payer')
    const payer = requestPayer ?? configuredPayer
    const paymentContext = Object.freeze({
      operationId,
      signal: signal ?? neverAborted(),
      // Stryker disable next-line ConditionalExpression: funding drops an explicit undefined payer exactly like an omitted one
      ...(payer === undefined ? {} : { payer }),
    })
    const prepared = await lifecycle.beforePayment(mppxRequirement(challenge), paymentContext)
    const settle = (error?: unknown, sent = false) => {
      if (error === undefined) lifecycle.paymentSettled(paymentContext)
      // A payment that may have been sent counts as paid, and its failure is still reported.
      else if (sent) lifecycle.paymentSettled(paymentContext, { error: signingError(error) })
      else lifecycle.paymentFailed(signingError(error), paymentContext)
    }
    try {
      const funding = prepared?.funding ? { funding: immutableSnapshot(prepared.funding) } : {}
      const context = preparedContext(challenge, prepared?.context)
      if (context === undefined)
        return { prepared: prepared?.funding ? Object.freeze(funding) : undefined, settle }
      return {
        prepared: Object.freeze({
          // Machine-fetch's own Tempo context sets only `autoSwap`, outside `compose`, which sees
          // only the configured funders' contexts.
          credentialContext: isTempoContext(context)
            ? withAutoSwap(credentialContext, context)
            : combine(credentialContext, context),
          ...funding,
        }),
        settle,
      }
    } catch (error) {
      settle(error)
      throw error
    }
  }
  const extension: MppxExtension = Object.freeze({
    async preparePayment(context: Parameters<DeferredPreparation>[0]) {
      const { prepared, settle } = await prepare(context)
      settle()
      return prepared
    },
  })
  deferred.set(extension, prepare)
  return extension
}

/**
 * The part of an mppx client {@link mppxCreateCredential} drives: mppx's own challenge selection
 * and signing. Any `Mppx.create` client fits.
 */
export type MppxCredentialClient<transport extends Transport.AnyTransport = Transport.Transport> =
  Readonly<{
    preparePayment(response: Transport.ResponseOf<transport>): Promise<
      Readonly<{
        challenge: Challenge.Challenge
        createCredential(context?: never): Promise<string>
      }>
    >
  }>

/** Options for {@link mppxCreateCredential}. */
export type MppxCreateCredentialOptions = Readonly<{
  /** Extension from {@link mppxExtension} whose policy and funders gate signing. */
  extension: MppxExtension
  /** Method-specific credential context the host would pass to Mppx. */
  credentialContext?: unknown
  /**
   * Caller-chosen operation ID. Persist it before calling so funding interrupted by a crash can be
   * recovered; use one ID per payment.
   * @default crypto.randomUUID()
   */
  operationId?: string | undefined
  /** Cancels preparation; checked again just before signing. */
  signal?: AbortSignal | undefined
  /** Account that will sign the credential; see {@link MppxExtension}. */
  payer?: string | undefined
}>

/**
 * Creates the credential for a 402 response through machine-fetch: mppx selects the challenge, the
 * extension resolves, checks policy, and funds it, and only then does mppx sign. Any rejection
 * stops signing. The signed credential must answer the prepared challenge. A failure while mppx
 * creates the credential for a Tempo challenge that allows push mode counts as paid, since mppx
 * sends that payment itself before the credential exists.
 */
export async function mppxCreateCredential<const transport extends Transport.AnyTransport>(
  mppx: MppxCredentialClient<transport>,
  response: Transport.ResponseOf<transport>,
  options: MppxCreateCredentialOptions,
): Promise<string> {
  const { credentialContext, extension, operationId, payer, signal } = options
  const payment = await mppx.preparePayment(response)
  const { challenge } = payment
  const request = { challenge, credentialContext, operationId, payer, signal }
  // An extension from mppxExtension settles after signing, so a signing failure releases the
  // payment, unless it may have been sent; any other extension settles on its own terms.
  const prepare = deferred.get(extension)
  const { prepared, settle } = prepare
    ? await prepare(request)
    : { prepared: await extension.preparePayment(request), settle: () => undefined }
  let signing = false
  try {
    signal?.throwIfAborted()
    const context =
      prepared?.credentialContext === undefined ? credentialContext : prepared.credentialContext
    signing = true
    const credential = await payment.createCredential(context as never)
    // A challenge.received listener may substitute its own credential; never return one for a
    // challenge policy did not check.
    if (Credential.deserialize(credential).challenge.id !== challenge.id)
      throw new InvalidConfigurationError('The signed credential answers a different challenge')
    settle()
    return credential
  } catch (error) {
    settle(error, signing && sendsWhileSigning(challenge))
    throw error
  }
}

function createMppxPayment<
  const methods extends Mppx.Methods,
  const transport extends Transport.AnyTransport,
>({
  autoSwap,
  maxPaymentRetries,
  rejectPolyfill,
  ...settings
}: Omit<Mppx.create.Config<methods, transport>, 'onChallenge' | 'polyfill'> &
  MppxAutoSwapOptions & { rejectPolyfill?: boolean | undefined }): PaymentClient<unknown> {
  // mppx retries a 402 by signing again, three times by default; one paid attempt keeps a request
  // to one payment unless the caller asks for more (and sets allowRepay).
  const config = { ...settings, maxPaymentRetries: maxPaymentRetries ?? 1 }
  return Object.freeze({
    funders: Object.freeze([tempoFunder(autoSwap)]),
    bind({ beforePayment, paymentFailed }) {
      const raw = Mppx.create({ ...config, polyfill: false }).rawFetch
      return Object.freeze({
        // mppx event listeners are observational and swallow listener errors. A request-local
        // wrapper with onChallenge keeps policy rejection fail-closed before credential creation
        // and hands the hook this request's payment context.
        async fetch(input, init, context) {
          context.signal.throwIfAborted()
          if (rejectPolyfill) assertNotPolyfilled(raw)
          return Mppx.create({
            ...config,
            fetch: raw,
            polyfill: false,
            async onChallenge(challenge, { createCredential }) {
              const prepared = await beforePayment(mppxRequirement(challenge), context)
              let signing = false
              try {
                // Observers and other callbacks may cancel after the hook settles; never sign then.
                context.signal.throwIfAborted()
                signing = true
                return await createCredential(
                  preparedContext(challenge, prepared?.context) as never,
                )
              } catch (error) {
                // A payment that may have been sent is not released: the request's settlement
                // counts it as paid and reports the failure.
                if (!(signing && sendsWhileSigning(challenge)))
                  paymentFailed?.(signingError(error), context)
                throw error
              }
            },
          }).fetch(input, init)
        },
        raw,
      })
    },
  })
}

/**
 * The funder's credential context. Only an undefined context counts as none; `null` is a context. A Tempo payment with none
 * keeps mppx auto-swap off, so the method's own settings never swap outside machine-fetch policy,
 * such as for an unknown token.
 */
function preparedContext(challenge: Challenge.Challenge, context: unknown): unknown {
  if (context !== undefined) return context
  return challenge.method === 'tempo' ? autoSwapDisabled.context : undefined
}

/** Sets only the built-in `autoSwap` on the host's Tempo credential context. */
function withAutoSwap(current: unknown, context: TempoContext): unknown {
  if (current === undefined) return context
  if (!isRecord(current))
    throw new InvalidConfigurationError(
      'Cannot set Tempo auto-swap on a non-object Mppx credential context',
    )
  return Object.freeze({ ...current, autoSwap: context.autoSwap })
}

/**
 * Whether mppx may send the payment while it creates the credential: in push mode, mppx's Tempo
 * method broadcasts the transfer itself, and it allows push whenever the challenge names no modes.
 * A failure then may follow a sent payment. A zero amount is a signed proof, which sends nothing.
 */
function sendsWhileSigning(challenge: Challenge.Challenge): boolean {
  if (challenge.method !== 'tempo' || challenge.request.amount === '0') return false
  const modes = recordField(challenge.request, 'methodDetails')?.supportedModes
  return !Array.isArray(modes) || modes.includes('push')
}

/**
 * mppx marks each challenge it translates from an x402 response with this global symbol, as a
 * non-enumerable property its challenge snapshots keep. A challenge's ID is chosen by the server,
 * so only this mark tells a translated challenge from a native one.
 */
const x402Challenge = Symbol.for('mppx.x402.challenge')

/** Whether mppx translated the challenge from an x402 response. */
function isX402Challenge(challenge: Challenge.Challenge): boolean {
  return (challenge as unknown as Readonly<Record<symbol, unknown>>)[x402Challenge] === true
}

/**
 * Converts an MPP or mppx-translated x402 challenge to the common model. Only a challenge mppx
 * marked as translated from x402 is read as x402; any other challenge, whatever its ID, is read as
 * the native challenge mppx signs.
 */
export function mppxRequirement(challenge: Challenge.Challenge): PaymentRequirement {
  if (isX402Challenge(challenge)) return normalizeX402Challenge(challenge)
  // Native MPP request fields are method-defined. Normalize the shared conventions after mppx has
  // selected the method; x402 is handled above by its concrete public schema.
  const request = challenge.request
  const methodDetails = recordField(request, 'methodDetails')
  const asset = stringField(request, 'currency') ?? stringField(request, 'asset')
  if (!asset) throw invalidPayment('Mppx payment challenge has no asset')
  const recipient = stringField(request, 'recipient') ?? stringField(request, 'payTo')
  const decimals = numberField(request, 'decimals') ?? numberField(methodDetails ?? {}, 'decimals')
  const currency =
    stringField(request, 'currencyCode') ??
    (challenge.method === 'stripe' ? stringField(request, 'currency')?.toUpperCase() : undefined)
  const amount = parseAtomicAmount(request.amount ?? request.maxAmountRequired)
  return immutableSnapshot({
    protocol: 'mpp',
    method: challenge.method,
    intent: challenge.intent,
    network: nativeNetwork(challenge.method, request, methodDetails),
    asset,
    amount,
    ...(recipient ? { recipient } : {}),
    resource: challenge.realm,
    ...(decimals !== undefined ? { decimals } : {}),
    ...(currency ? { currency } : {}),
    ...(machineTokenFunding(challenge, asset, amount, methodDetails)
      ? { unboundedFunding: true }
      : {}),
    metadata: { challengeMeta: challenge.meta, request },
  })
}

/** mppx's first-party machine token, at this address on Tempo mainnet and Moderato. */
const machineToken = '0x20c000000000000000000000f37de3740adec032'

/**
 * Whether mppx may pay by swapping its machine token, which ignores auto-swap context, and debit
 * the transaction fee in a token it selects; neither debit is known before signing. A zero amount
 * is a signed proof, and a payment in the machine token itself funds nothing. The flag comes from
 * the challenge mppx itself reads, so trusting it only makes funding stricter.
 */
function machineTokenFunding(
  challenge: Challenge.Challenge,
  asset: string,
  amount: bigint,
  methodDetails: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return (
    challenge.method === 'tempo' &&
    challenge.intent === 'charge' &&
    amount > 0n &&
    methodDetails?.machineTokenEnabled === true &&
    asset.toLowerCase() !== machineToken
  )
}

function normalizeX402Challenge(challenge: Challenge.Challenge): PaymentRequirement {
  const parsed = X402.PaymentRequirementsSchema.safeParse(challenge.request)
  if (!parsed.success) throw invalidPayment('Invalid Mppx x402 payment challenge', parsed.error)
  const resource = stringField(recordField(challenge.request, 'resource') ?? {}, 'url')
  // mppx translates only x402 v2 challenges.
  return immutableSnapshot(x402PaymentRequirement(parsed.data, resource ?? challenge.realm, 2))
}

/** Native methods that mppx signs on `methodDetails.chainId`, or else on a chain of its own. */
const chainMethods: ReadonlySet<string> = new Set(['tempo', 'evm'])

/**
 * The network a native method signs on. A method may name it several ways, and they must agree:
 * policy and funders would otherwise see a different network than the one that is paid. mppx's
 * `tempo` and `evm` methods sign on `methodDetails.chainId` alone, and on a chain the client
 * picks when it is absent, so such a challenge must name it.
 */
function nativeNetwork(
  method: string,
  request: Readonly<Record<string, unknown>>,
  methodDetails: Readonly<Record<string, unknown>> | undefined,
): string {
  const signed = chainNetwork(methodDetails?.chainId)
  const named = [stringField(request, 'network'), chainNetwork(request.chainId), signed].filter(
    (network) => network !== undefined,
  )
  if (chainMethods.has(method) && signed === undefined)
    throw invalidPayment(`Mppx ${method} payment challenge names no methodDetails.chainId`)
  const [network = networkFromId(method, methodDetails?.networkId) ?? `mpp:${method}`] = named
  if (named.some((other) => other !== network))
    throw invalidPayment('Mppx payment challenge names conflicting networks')
  return parseNetwork(network)
}

function chainNetwork(chainId: unknown): string | undefined {
  if (chainId === undefined) return undefined
  if (!Number.isSafeInteger(chainId) || (chainId as number) <= 0)
    throw invalidPayment('Payment chain ID must be a positive safe integer')
  return `eip155:${chainId}`
}

function networkFromId(method: string, value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? `${method}:${value}` : undefined
}

function stringField(value: Readonly<Record<string, unknown>>, key: string): string | undefined {
  return typeof value[key] === 'string' ? value[key] : undefined
}

function numberField(value: Readonly<Record<string, unknown>>, key: string): number | undefined {
  return typeof value[key] === 'number' ? value[key] : undefined
}

function recordField(
  value: Readonly<Record<string, unknown>>,
  key: string,
): Readonly<Record<string, unknown>> | undefined {
  const field = value[key]
  return isRecord(field) ? field : undefined
}
