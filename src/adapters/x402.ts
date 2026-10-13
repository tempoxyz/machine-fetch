import type { PaymentCreationContext, x402Client } from '@x402/core/client'
import { wrapFetchWithPayment } from '@x402/fetch'
import { machineFetch } from '../core/machine-fetch.js'
import type {
  BeforePayment,
  MachineFetch,
  MachineFetchOptions,
  PaymentClient,
  PaymentRequirement,
} from '../interfaces/payment.js'
import { requestSignal, x402PaymentRequirement } from './shared.js'

type ClientState = {
  handler: BeforePayment | undefined
  signal: AbortSignal | undefined
  pending: Promise<void>
}

const states = new WeakMap<x402Client, ClientState>()

/** Options for adapting an existing official x402 client. */
export type FromX402Options = Readonly<{
  /** Unwrapped transport used for both the initial request and paid retry. @default globalThis.fetch */
  fetch?: typeof globalThis.fetch | undefined
}>

/** Core machine-fetch options for the x402 convenience wrapper. */
export type X402FetchOptions = Omit<MachineFetchOptions, 'client'> & FromX402Options

/** Wraps an existing official x402 client as a paid Fetch function. */
export function x402Fetch(client: x402Client, options: X402FetchOptions = {}): MachineFetch {
  const { fetch, ...core } = options
  return machineFetch({ ...core, client: fromX402(client, { fetch }) })
}

/** Adapts an existing official x402 client and preserves all registered schemes and policies. */
export function fromX402(client: x402Client, options: FromX402Options = {}): PaymentClient {
  const raw = options.fetch ?? globalThis.fetch
  const state = getState(client)
  return {
    bind({ beforePayment }) {
      if (state.handler) throw new TypeError('This x402 client is already bound to machine-fetch')
      state.handler = beforePayment
      return {
        fetch: (input, init) => {
          const signal = requestSignal(input, init)
          signal?.throwIfAborted()
          // The upstream hook has no request context. Serialize only credential creation so
          // concurrent HTTP requests cannot lend one another an abort signal.
          let failure: { error: unknown } | undefined
          const scoped = new Proxy(client, {
            get(target, key) {
              if (key === 'createPaymentPayload')
                return (...args: Parameters<x402Client['createPaymentPayload']>) => {
                  const run = state.pending.then(async () => {
                    signal?.throwIfAborted()
                    state.signal = signal ?? undefined
                    try {
                      const result = await target.createPaymentPayload(...args)
                      signal?.throwIfAborted()
                      return result
                    } finally {
                      state.signal = undefined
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
          if (state.handler === beforePayment) state.handler = undefined
        },
      }
    },
  }
}

/** Converts an official x402 selection to the common payment model. */
export function x402Requirement(context: PaymentCreationContext): PaymentRequirement {
  return x402PaymentRequirement(
    context.selectedRequirements,
    context.paymentRequired.resource.url,
    context.paymentRequired.x402Version,
  )
}

function getState(client: x402Client): ClientState {
  const existing = states.get(client)
  if (existing) return existing
  const state: ClientState = { handler: undefined, signal: undefined, pending: Promise.resolve() }
  states.set(client, state)
  client.onBeforePaymentCreation(async (context) => {
    try {
      if (state.handler) {
        state.signal?.throwIfAborted()
        const prepared = await state.handler(x402Requirement(context), { signal: state.signal })
        state.signal?.throwIfAborted()
        if (prepared?.context !== undefined)
          throw new TypeError('x402 funders cannot provide credential context')
      }
    } catch (cause) {
      // This hook runs outside upstream credential recovery, so rejection cannot be bypassed.
      throw cause instanceof Error ? cause : new Error('Payment preparation failed')
    }
  })
  return state
}
