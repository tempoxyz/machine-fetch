import type { PaymentCreationContext, x402Client } from '@x402/core/client'
import type { PaymentRequired } from '@x402/core/types'
import { wrapFetchWithPayment } from '@x402/fetch'
import { MachineFetchError } from '../core/errors.js'
import { machineFetch } from '../core/machine-fetch.js'
import type {
  BeforePayment,
  MachineFetch,
  MachineFetchOptions,
  PaymentClient,
  PaymentContext,
  PaymentRequirement,
} from '../interfaces/payment.js'
import { invalidPayment, x402PaymentRequirement } from './shared.js'

/** One `bind` call; its identity distinguishes it from later bindings of the same client. */
type Binding = Readonly<{ beforePayment: BeforePayment }>

/** Credential creation started by a bound fetch, matched to upstream hooks by challenge identity. */
type Creation = Readonly<{
  binding: Binding
  context: PaymentContext
  paymentRequired: PaymentRequired
}>

type ClientState = {
  binding: Binding | undefined
  creation: Creation | undefined
  pending: Promise<void>
}

const states = new WeakMap<x402Client, ClientState>()

/** Options for adapting an existing official x402 client. */
export type FromX402Options = Readonly<{
  /** Unwrapped transport used for both the initial request and paid retry. @default globalThis.fetch */
  fetch?: typeof globalThis.fetch | undefined
}>

/** Core machine-fetch options for the x402 convenience wrapper; funders cannot return context. */
export type X402FetchOptions = Omit<MachineFetchOptions, 'client'> & FromX402Options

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
  const state = getState(client)
  return {
    bind({ beforePayment }) {
      if (state.binding)
        throw new MachineFetchError('This x402 client is already bound to machine-fetch', {
          code: 'INVALID_CONFIGURATION',
        })
      const binding: Binding = Object.freeze({ beforePayment })
      state.binding = binding
      return {
        fetch: async (input, init, context) => {
          if (state.binding !== binding) throw disposed()
          context.signal.throwIfAborted()
          // The upstream hook has no request context. Serialize only credential creation so
          // concurrent HTTP requests cannot lend one another a payment context.
          let failure: { error: unknown } | undefined
          const scoped = new Proxy(client, {
            get(target, key) {
              if (key === 'createPaymentPayload')
                return (paymentRequired: PaymentRequired) => {
                  const run = state.pending.then(async () => {
                    if (state.binding !== binding) throw disposed()
                    context.signal.throwIfAborted()
                    state.creation = { binding, context, paymentRequired }
                    try {
                      const payload = await target.createPaymentPayload(paymentRequired)
                      if (state.binding !== binding) throw disposed()
                      context.signal.throwIfAborted()
                      return payload
                    } finally {
                      state.creation = undefined
                    }
                  })
                  state.pending = run.then(
                    () => undefined,
                    () => undefined,
                  )
                  return run.catch((error) => {
                    failure = { error }
                    throw error
                  })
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
  return x402PaymentRequirement(context.selectedRequirements, resource.url, x402Version)
}

function getState(client: x402Client): ClientState {
  const existing = states.get(client)
  if (existing) return existing
  const state: ClientState = { binding: undefined, creation: undefined, pending: Promise.resolve() }
  states.set(client, state)
  // Upstream hooks cannot be removed, so one hook per client serves every binding and fails closed
  // for any credential creation that the current binding did not start.
  client.onBeforePaymentCreation(async (upstream) => {
    try {
      const creation = state.creation
      if (creation?.paymentRequired !== upstream.paymentRequired) {
        if (state.binding || creation)
          throw new MachineFetchError(
            'A bound x402 client creates payments only through its fetch',
            {
              code: 'INVALID_CONFIGURATION',
            },
          )
        return
      }
      if (creation.binding !== state.binding) throw disposed()
      const prepared = await creation.binding.beforePayment(
        x402Requirement(upstream),
        creation.context,
      )
      // Observers and other callbacks may cancel after the hook settles; never sign then.
      creation.context.signal.throwIfAborted()
      if (creation.binding !== state.binding) throw disposed()
      if (prepared?.context !== undefined)
        throw new MachineFetchError('x402 funders cannot provide credential context', {
          code: 'INVALID_CONFIGURATION',
        })
    } catch (cause) {
      // This hook runs outside upstream credential recovery, so rejection cannot be bypassed.
      throw cause instanceof Error ? cause : new Error('Payment preparation failed')
    }
  })
  return state
}

function disposed(): MachineFetchError {
  return new MachineFetchError('x402 payment client binding was disposed', { code: 'DISPOSED' })
}
