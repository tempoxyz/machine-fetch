import type { PaymentCreationContext, x402Client } from '@x402/core/client'
import type { PaymentRequired } from '@x402/core/types'
import { wrapFetchWithPayment } from '@x402/fetch'
import {
  type BaseError,
  DisposedError,
  InvalidConfigurationError,
  LimitExceededError,
} from '../core/errors.js'
import { machineFetch } from '../core/machine-fetch.js'
import type {
  BeforePayment,
  MachineFetch,
  MachineFetchFromOptions,
  PaymentClient,
  PaymentContext,
  PaymentFailed,
  PaymentRequirement,
} from '../interfaces/payment.js'
import { invalidPayment, isMppxWrapper, signingError, x402PaymentRequirement } from './shared.js'

/** One `bind` call; its identity distinguishes it from later bindings of the same client. */
type Binding = Readonly<{
  beforePayment: BeforePayment
  paymentFailed?: PaymentFailed | undefined
  /** Aborts when the binding is disposed, so payments queued for signing stop waiting. */
  disposed: AbortSignal
}>

/**
 * Credential creation started by a bound fetch. Upstream hooks find it by the identity of the
 * challenge object, which the official fetch wrapper parses afresh for each request.
 */
type Creation = {
  readonly binding: Binding
  readonly context: PaymentContext
  /** Releases the client's signing lock once this creation holds it. */
  release: (() => void) | undefined
  /** Set once `beforePayment` resolved, so a later failure must be reported as unsigned. */
  prepared: boolean
}

type ClientState = {
  binding: Binding | undefined
  creations: Map<PaymentRequired, Creation>
  /** Settles when the last creation queued for signing releases the lock. */
  signing: Promise<void>
}

const states = new WeakMap<x402Client, ClientState>()

/** Options for adapting an existing official x402 client. */
export type FromX402Options = Readonly<{
  /**
   * Unwrapped transport used for both the initial request and paid retry; an mppx payment wrapper,
   * such as the polyfill `Mppx.create` installs by default, is rejected.
   * @default globalThis.fetch
   */
  fetch?: typeof globalThis.fetch | undefined
}>

/** Core machine-fetch options for the x402 convenience wrapper; funders cannot return context. */
export type X402FetchOptions = MachineFetchFromOptions & FromX402Options

/** Wraps an existing official x402 client as a paid Fetch function. */
export function x402Fetch(client: x402Client, options: X402FetchOptions = {}): MachineFetch {
  const { fetch, ...core } = options
  return machineFetch({ ...core, client: fromX402(client, { fetch }) })
}

/**
 * Adapts an existing official x402 client and preserves all registered schemes and policies.
 * While bound, the client creates payments only through the bound fetch; other credential creation
 * on it is rejected. After `dispose`, the binding's fetch rejects and the client may be rebound.
 */
export function fromX402(client: x402Client, options: FromX402Options = {}): PaymentClient<never> {
  const raw = options.fetch ?? globalThis.fetch
  // It would pay any mppx challenge itself, without machine-fetch's limits.
  if (isMppxWrapper(raw))
    throw new InvalidConfigurationError(
      'The x402 transport is an mppx payment wrapper that bypasses machine-fetch policy; pass an unwrapped fetch, create the mppx client with polyfill: false, or call Mppx.restore()',
    )
  const state = getState(client)
  return {
    bind({ beforePayment, paymentFailed }) {
      if (state.binding)
        throw new InvalidConfigurationError('This x402 client is already bound to machine-fetch')
      const disposal = new AbortController()
      const binding: Binding = Object.freeze({
        beforePayment,
        paymentFailed,
        disposed: disposal.signal,
      })
      state.binding = binding
      return {
        fetch: async (input, init, context) => {
          if (state.binding !== binding) throw disposed()
          context.signal.throwIfAborted()
          // The upstream hook has no request context: it finds this request's creation by challenge
          // identity, so concurrent requests fund in parallel without lending one another a context.
          let failure: { error: unknown } | undefined
          const scoped = new Proxy(client, {
            get(target, key) {
              if (key === 'createPaymentPayload')
                return async (paymentRequired: PaymentRequired) => {
                  try {
                    if (state.binding !== binding) throw disposed()
                    context.signal.throwIfAborted()
                    const creation: Creation = {
                      binding,
                      context,
                      release: undefined,
                      prepared: false,
                    }
                    state.creations.set(paymentRequired, creation)
                    try {
                      const payload = await target.createPaymentPayload(paymentRequired)
                      if (state.binding !== binding) throw disposed()
                      context.signal.throwIfAborted()
                      return payload
                    } catch (error) {
                      // The payload was not signed, or is discarded unsent.
                      if (creation.prepared) binding.paymentFailed?.(signingError(error), context)
                      throw spendControlLimit(error)
                    } finally {
                      state.creations.delete(paymentRequired)
                      creation.release?.()
                    }
                  } catch (error) {
                    failure = { error }
                    throw error
                  }
                }
              const value = Reflect.get(target, key)
              // Stryker disable next-line ConditionalExpression: upstream reads only methods through this proxy
              return typeof value === 'function' ? value.bind(target) : value
            },
          })
          // Upstream replaces credential failures with generic errors. Restore the original
          // captured by this request without mixing failures between concurrent requests.
          return wrapFetchWithPayment(raw, scoped)(input, init).catch((error) => {
            if (failure) throw failure.error
            throw error
          })
        },
        raw,
        dispose: () => {
          if (state.binding === binding) state.binding = undefined
          disposal.abort()
        },
      }
    },
  }
}

/** Converts an official x402 selection to the common payment model. */
export function x402Requirement(context: PaymentCreationContext): PaymentRequirement {
  // Version 1 challenges carry no resource object; the declared type only describes version 2.
  const { resource, x402Version } = context.paymentRequired as Partial<PaymentRequired>
  if (x402Version !== 2 || typeof resource?.url !== 'string')
    throw invalidPayment('Only x402 version 2 payment challenges are supported')
  // Upstream does not validate the server's requirement fields; reject malformed ones as untrusted.
  const selection: unknown = context.selectedRequirements
  if (!isRecord(selection)) throw invalidPayment('x402 payment requirement must be an object')
  for (const field of ['scheme', 'network', 'asset', 'payTo'] as const) {
    const value = selection[field]
    if (typeof value !== 'string' || value === '')
      throw invalidPayment(`x402 payment requirement ${field} must be a non-empty string`)
  }
  if (selection.extra !== undefined && !isRecord(selection.extra))
    throw invalidPayment('x402 payment requirement extra must be an object')
  return x402PaymentRequirement(context.selectedRequirements, resource.url, x402Version)
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getState(client: x402Client): ClientState {
  const existing = states.get(client)
  if (existing) return existing
  const state: ClientState = {
    binding: undefined,
    creations: new Map(),
    signing: Promise.resolve(),
  }
  states.set(client, state)
  // Upstream hooks cannot be removed, so one hook per client serves every binding and fails closed
  // for any credential creation that the current binding did not start.
  client.onBeforePaymentCreation(async (upstream) => {
    try {
      const creation = state.creations.get(upstream.paymentRequired)
      if (!creation) {
        if (state.binding || state.creations.size > 0)
          throw new InvalidConfigurationError(
            'A bound x402 client creates payments only through its fetch',
            {},
          )
        return
      }
      if (creation.binding !== state.binding) throw disposed()
      // Funding can take minutes, so it runs outside the signing lock.
      const prepared = await creation.binding.beforePayment(
        x402Requirement(upstream),
        creation.context,
      )
      creation.prepared = true
      // Observers and other callbacks may cancel after the hook settles; never sign then.
      creation.context.signal.throwIfAborted()
      if (creation.binding !== state.binding) throw disposed()
      if (prepared?.context !== undefined)
        throw new InvalidConfigurationError('x402 funders cannot provide credential context')
      // Signing is serialized per client: its scheme signs one credential at a time, and a request
      // cancelled or disposed while queued never signs.
      creation.release = await lock(
        state,
        AbortSignal.any([creation.context.signal, creation.binding.disposed]),
      )
      creation.context.signal.throwIfAborted()
      if (creation.binding !== state.binding) throw disposed()
    } catch (cause) {
      // This hook runs outside upstream credential recovery, so rejection cannot be bypassed.
      throw cause instanceof Error ? cause : new Error('Payment preparation failed')
    }
  })
  return state
}

/**
 * Waits for the client's signing lock and returns its release, or stops waiting once `signal`
 * aborts, so a payment queued behind a hung signer can fail and release its reservation. One that
 * stops keeps its place: its release passes the lock on only after the holder before it releases,
 * so signing stays one at a time.
 */
async function lock(state: ClientState, signal: AbortSignal): Promise<() => void> {
  const previous = state.signing
  let release!: () => void
  state.signing = new Promise((resolve) => {
    release = resolve
  })
  const acquired = await new Promise<boolean>((resolve) => {
    const abort = () => resolve(false)
    signal.addEventListener('abort', abort, { once: true })
    void previous.then(() => {
      signal.removeEventListener('abort', abort)
      resolve(true)
    })
  })
  return acquired ? release : () => void previous.then(release)
}

/**
 * Upstream rejects a challenge its spend controls or policies filter out with a plain `Error`;
 * report it as the local limit it is, keeping the original as the cause.
 */
function spendControlLimit(error: unknown): unknown {
  if (
    error instanceof Error &&
    error.constructor === Error &&
    /^All payment requirements were (rejected by spendControls|filtered out by policies)/.test(
      error.message,
    )
  )
    return new LimitExceededError('x402 client spend controls rejected the payment', {
      cause: error,
    })
  return error
}

function disposed(): BaseError {
  return new DisposedError('x402 payment client binding was disposed')
}
