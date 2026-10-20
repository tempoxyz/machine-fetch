import type {
  FundingCompleteEvent,
  PaymentEvent,
  PaymentFailedEvent,
  PaymentObservers,
} from '../src/interfaces/payment.js'

/** A lifecycle callback's payload, tagged with the callback that received it. */
export type ObservedEvent =
  | (PaymentEvent & Readonly<{ type: 'payment.challenge' }>)
  | (FundingCompleteEvent & Readonly<{ type: 'funding.complete' }>)
  | (PaymentEvent & Readonly<{ type: 'payment.ready' }>)
  | (PaymentFailedEvent & Readonly<{ type: 'payment.failed' }>)

/** Tags a payload, keeping it frozen when the library froze it so tests can still assert that. */
function tag<event extends object, type extends ObservedEvent['type']>(type: type, event: event) {
  const tagged = { type, ...event }
  return (Object.isFrozen(event) ? Object.freeze(tagged) : tagged) as unknown as ObservedEvent
}

/** Routes all four lifecycle callbacks into one handler, so tests can assert their order. */
export function observe(handler: (event: ObservedEvent) => unknown): PaymentObservers {
  return {
    onPaymentRequired: (event) => handler(tag('payment.challenge', event)) as Promise<void>,
    onFundingComplete: (event) => handler(tag('funding.complete', event)) as Promise<void>,
    onPaymentReady: (event) => handler(tag('payment.ready', event)) as Promise<void>,
    onPaymentFailed: (event) => handler(tag('payment.failed', event)) as Promise<void>,
  }
}
