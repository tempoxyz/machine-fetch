import { x402Client } from '@x402/core/client'
import { describe, expect, test } from 'vitest'
import { Errors, MachineFetch, type Payment } from '../index.js'
import { MppxFetch } from './mppx.js'
import { X402Fetch } from './x402.js'

const client: Payment.Client = {
  bind: () => ({ fetch: async () => new Response(), raw: globalThis.fetch }),
}
/** Rejected before the client is inspected, so its shape does not matter here. */
const mppx = {} as Parameters<typeof MppxFetch.client>[0]

/** Every MachineFetch.create option, as an untyped or migrating caller might misplace it. */
const machineFetchOptions: Record<string, unknown> = {
  allowRepay: true,
  authorize: () => undefined,
  deadlineMs: 30_000,
  funders: [],
  maxFundingSpend: [],
  maxPayment: { value: '0.01', currency: 'USD' },
  maxSlippageBps: 50,
  onFundingComplete: () => undefined,
  onPaymentComplete: () => undefined,
  onPaymentFailed: () => undefined,
  onPaymentReady: () => undefined,
  onPaymentRequired: () => undefined,
  payer: '0x0000000000000000000000000000000000000001',
  sameCurrencyOnly: true,
  tokens: [],
}

const adapters: readonly Readonly<{ adapter: string; run: (options: object) => unknown }>[] = [
  { adapter: 'X402Fetch.client', run: (options) => X402Fetch.client(new x402Client(), options) },
  { adapter: 'MppxFetch.client', run: (options) => MppxFetch.client(mppx, options) },
]

describe('MachineFetch.create options passed to an adapter', () => {
  test.each(
    adapters.flatMap(({ adapter, run }) =>
      Object.entries(machineFetchOptions).map(([key, value]) => ({ adapter, run, key, value })),
    ),
  )('$adapter rejects $key instead of ignoring it', ({ adapter, run, key, value }) => {
    const options = { [key]: value } as Record<string, unknown>
    expect(() => run(options)).toThrow(
      new Errors.InvalidConfigurationError(
        `${key} is a MachineFetch.create option, which ${adapter} would ignore; pass it to MachineFetch.create`,
      ),
    )
  })

  test.each(adapters)('$adapter rejects an explicit undefined maxPayment too', ({ run }) => {
    expect(() => run({ maxPayment: undefined } as Record<string, unknown>)).toThrow(
      Errors.InvalidConfigurationError,
    )
  })

  test('X402Fetch.client accepts its own fetch', () => {
    expect(X402Fetch.client(new x402Client(), { fetch: async () => new Response() })).toBeDefined()
  })
})

describe('adapter options passed to MachineFetch.create', () => {
  test.each<{ key: string; value: unknown; adapter: string }>([
    { key: 'acceptPaymentPolicy', value: 'always', adapter: 'MppxFetch.client' },
    { key: 'attestation', value: {}, adapter: 'MppxFetch.client' },
    { key: 'autoSwap', value: false, adapter: 'MppxFetch.client' },
    { key: 'fetch', value: globalThis.fetch, adapter: 'X402Fetch.client' },
    { key: 'identity', value: [], adapter: 'MppxFetch.client' },
    { key: 'maxPaymentRetries', value: 1, adapter: 'MppxFetch.client' },
    { key: 'orderChallenges', value: () => [], adapter: 'MppxFetch.client' },
    { key: 'paymentPreferences', value: {}, adapter: 'MppxFetch.client' },
    { key: 'autoSwap', value: undefined, adapter: 'MppxFetch.client' },
  ])('rejects $key ($value) instead of ignoring it', ({ key, value, adapter }) => {
    const options = { [key]: value } as Record<string, unknown>
    expect(() => MachineFetch.create({ client, ...options })).toThrow(
      new Errors.InvalidConfigurationError(
        `${key} is a ${adapter} option, which MachineFetch.create would ignore; pass it to ${adapter}`,
      ),
    )
  })
})
