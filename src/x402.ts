import type { PaymentCreationContext, x402Client } from '@x402/core/client'
import { wrapFetchWithPayment } from '@x402/fetch'
import type { BeforePayment, PaymentClient, PaymentRequirement } from './types.js'

type ClientState = {
  handler: BeforePayment | undefined
}

const states = new WeakMap<x402Client, ClientState>()

/** Options for adapting an existing official x402 client. */
export type FromX402Options = Readonly<{
  fetch?: typeof globalThis.fetch
}>

/** Adapts an existing official x402 client and preserves all registered schemes and policies. */
export function fromX402(client: x402Client, options: FromX402Options = {}): PaymentClient {
  const raw = options.fetch ?? globalThis.fetch
  const state = getState(client)
  return {
    name: 'x402',
    protocols: ['x402'],
    bind({ beforePayment }) {
      if (state.handler) throw new TypeError('This x402 client is already bound to machine-fetch')
      state.handler = beforePayment
      return {
        fetch: wrapFetchWithPayment(raw, client),
        raw,
        dispose: () => {
          if (state.handler === beforePayment) state.handler = undefined
        },
      }
    },
  }
}

/** Converts an official x402 selection to the common payment model. */
export function normalizeX402Payment(context: PaymentCreationContext): PaymentRequirement {
  const requirement = context.selectedRequirements
  return {
    protocol: 'x402',
    method: requirement.scheme,
    intent: 'charge',
    network: requirement.network,
    asset: requirement.asset,
    amount: BigInt(requirement.amount),
    recipient: requirement.payTo,
    resource: context.paymentRequired.resource.url,
    metadata: { extra: requirement.extra, x402Version: context.paymentRequired.x402Version },
  }
}

function getState(client: x402Client): ClientState {
  const existing = states.get(client)
  if (existing) return existing
  const state: ClientState = { handler: undefined }
  states.set(client, state)
  client.onBeforePaymentCreation(async (context) => {
    try {
      if (state.handler) {
        const prepared = await state.handler(normalizeX402Payment(context))
        if (prepared?.context !== undefined)
          throw new TypeError('x402 payment sources cannot provide credential context')
      }
    } catch (cause) {
      return { abort: true, reason: safeMessage(cause) }
    }
  })
  return state
}

function safeMessage(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : 'Payment preparation failed'
  return message.slice(0, 200)
}
