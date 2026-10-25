import { describe, expect, test, vi } from 'vitest'
import { type ObservedEvent as MachineFetchEvent, observe } from '../../test/observe.js'
import type { Funder } from '../interfaces/funder.js'
import type { PaymentClient, PaymentContext, PaymentRequirement } from '../interfaces/payment.js'
import { DisposedError, InvalidConfigurationError, LimitExceededError } from './errors.js'
import { machineFetch, requestSignal } from './machine-fetch.js'
import { neverAborted } from './time.js'

const url = 'https://api.example.com/data'
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const disposed = new DisposedError('machine-fetch wrapper was disposed')
const invalidAttempt = new InvalidConfigurationError('Operation ID must be a non-empty string')

const requirement: PaymentRequirement = {
  protocol: 'x402',
  method: 'exact',
  intent: 'charge',
  network: 'eip155:8453',
  asset: '0x0000000000000000000000000000000000000001',
  amount: 100_000n,
  recipient: '0x0000000000000000000000000000000000000002',
}

/** A payment client that runs the hook once per request with the context it receives. */
function paymentClient() {
  const raw = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'))
  const dispose = vi.fn()
  const contexts: PaymentContext[] = []
  const fetch = vi.fn(
    async (input: RequestInfo | URL, init: RequestInit | undefined, context: PaymentContext) => {
      contexts.push(context)
      await hook(requirement, context)
      return raw(input, init)
    },
  )
  let hook: Parameters<PaymentClient['bind']>[0]['beforePayment'] = async () => undefined
  const client: PaymentClient = {
    bind({ beforePayment }) {
      hook = beforePayment
      return { fetch, raw, dispose }
    },
  }
  return { client, contexts, dispose, fetch, raw }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function thrown(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('Expected a throw')
}

describe('machineFetch', () => {
  test.each([
    { name: 'tries client funders after configured ones', configured: true, used: 'configured' },
    { name: 'uses client funders alone', configured: false, used: 'client' },
  ])('$name', async ({ configured, used }) => {
    const prepared: string[] = []
    const funder = (name: string): Funder => ({
      name,
      prepare: () => {
        prepared.push(name)
        return undefined
      },
    })
    const { client } = paymentClient()
    await machineFetch({
      client: { ...client, funders: [funder('client')] },
      ...(configured ? { funders: [funder('configured')] } : {}),
    })(url)
    expect(prepared).toEqual([used])
  })

  test('prepares a supported payment before fetching', async () => {
    const order: string[] = []
    const { client, raw } = paymentClient()
    raw.mockImplementation(async () => {
      order.push('fetch')
      return new Response('paid')
    })
    const fetcher = machineFetch({
      client,
      funders: [
        {
          name: 'source',
          resolve: (value) => ({
            requirement: { ...value, currency: 'USD', decimals: 6 },
            trusted: ['currency', 'decimals'],
          }),
          prepare: () => {
            order.push('prepare')
            return undefined
          },
        },
      ],
      maxPayment: { value: '0.10', currency: 'USD' },
    })

    expect(await (await fetcher(url)).text()).toBe('paid')
    expect(order).toEqual(['prepare', 'fetch'])
  })

  test('rejects a payment over its human-readable cap', async () => {
    const { client, raw } = paymentClient()
    const fetcher = machineFetch({
      client,
      funders: [
        {
          name: 'metadata',
          resolve: (value) => ({
            requirement: { ...value, currency: 'USD', decimals: 6 },
            trusted: ['currency', 'decimals'],
          }),
          prepare: () => undefined,
        },
      ],
      maxPayment: { value: '0.099999', currency: 'USD' },
    })

    await expect(fetcher(url)).rejects.toStrictEqual(
      new LimitExceededError('Payment exceeds maxPayment'),
    )
    expect(raw).not.toHaveBeenCalled()
  })

  test('rejects a second payment under one operation ID unless allowRepay is set', async () => {
    const { client, raw } = paymentClient()
    const fetcher = machineFetch({ client })

    await fetcher(url, { operationId: 'attempt-1' })
    await expect(fetcher(url, { operationId: 'attempt-1' })).rejects.toStrictEqual(
      new LimitExceededError('Operation already prepared a payment; set allowRepay to pay again', {
        hint: 'Set `allowRepay` to pay again under this operation ID, or skip the request.',
      }),
    )
    expect(raw).toHaveBeenCalledOnce()
  })

  test('validates policy when the wrapper is created, before binding', () => {
    const { client } = paymentClient()
    const bind = vi.spyOn(client, 'bind')

    expect(thrown(() => machineFetch({ client, deadlineMs: 0 }))).toStrictEqual(
      new InvalidConfigurationError('deadlineMs must be an integer from 1 to 86400000'),
    )
    expect(bind).not.toHaveBeenCalled()
  })

  test('passes one frozen payment context to the client, funder, and every event', async () => {
    const events: MachineFetchEvent[] = []
    const prepare = vi.fn<Funder['prepare']>(() => ({
      funding: { status: 'available', network: requirement.network, asset: 'x', amount: 1n },
    }))
    const { client, contexts } = paymentClient()
    const fetcher = machineFetch({
      client,
      funders: [{ name: 'source', prepare }],
      ...observe((event) => {
        events.push(event)
      }),
    })
    const controller = new AbortController()

    await fetcher(url, { signal: controller.signal })
    await flush()

    const [context] = contexts
    expect(context).toStrictEqual({
      operationId: expect.stringMatching(uuid),
      signal: controller.signal,
    })
    expect(Object.isFrozen(context)).toBe(true)
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining(requirement), {
      operationId: context?.operationId,
      policy: expect.any(Object),
      signal: controller.signal,
    })
    expect(events.map((event) => [event.type, event.operationId])).toEqual(
      ['payment.challenge', 'funding.complete', 'payment.ready'].map((type) => [
        type,
        context?.operationId,
      ]),
    )
  })

  test('carries the configured payer in every payment context', async () => {
    const payer = '0x0000000000000000000000000000000000000003'
    const { client, contexts } = paymentClient()
    const fetcher = machineFetch({ client, payer })

    await fetcher(url)
    await fetcher(url, { operationId: 'operation-1' })

    expect(contexts).toStrictEqual([
      { operationId: expect.stringMatching(uuid), signal: neverAborted(), payer },
      { operationId: 'operation-1', signal: neverAborted(), payer },
    ])
  })

  test.each<{ name: string; payer: unknown }>([
    { name: 'an empty string', payer: '' },
    { name: 'spaces', payer: '  ' },
    { name: 'a number', payer: 1 },
  ])('rejects $name as the payer before binding', ({ payer }) => {
    const { client } = paymentClient()
    const bind = vi.spyOn(client, 'bind')

    expect(thrown(() => machineFetch({ client, payer: payer as string }))).toStrictEqual(
      new InvalidConfigurationError('Payer must be a non-empty string'),
    )
    expect(bind).not.toHaveBeenCalled()
  })

  test('creates a new random operation ID for every call', async () => {
    const { client, contexts } = paymentClient()
    const fetcher = machineFetch({ client })

    await fetcher(url)
    await fetcher(url)

    const [first, second] = contexts.map((context) => context.operationId)
    expect(first).toMatch(uuid)
    expect(second).toMatch(uuid)
    expect(first).not.toBe(second)
  })

  test.each(['attempt-1', 'a', ' padded '])(
    'operationId %j is used unchanged and never sent to the paid server',
    async (operationId) => {
      const { client, contexts, raw } = paymentClient()
      const fetcher = machineFetch({ client, allowRepay: true })
      const headers = { accept: 'application/json' }

      await fetcher(url, { operationId })
      await fetcher(url, { headers, operationId })

      expect(contexts.map((context) => context.operationId)).toEqual([operationId, operationId])
      expect(contexts[0]).not.toBe(contexts[1])
      expect(raw.mock.calls).toEqual([
        [url, {}],
        [url, { headers }],
      ])
    },
  )

  test.each<{ name: string; init: RequestInit | undefined }>([
    { name: 'no init', init: undefined },
    { name: 'an init without operationId', init: { method: 'POST' } },
    {
      name: 'an undefined operationId',
      init: { method: 'POST', operationId: undefined } as RequestInit,
    },
    { name: 'a Request init', init: new Request(url, { method: 'POST', body: 'data' }) },
  ])('generates an operation ID and forwards $name unchanged', async ({ init }) => {
    const { client, contexts, raw } = paymentClient()
    const fetcher = machineFetch({ client })

    await fetcher(url, init)

    expect(contexts[0]?.operationId).toMatch(uuid)
    expect(raw.mock.calls[0]?.[1]).toBe(init)
  })

  test('reads every standard RequestInit member by property access when removing operationId', async () => {
    const { client, contexts, raw } = paymentClient()
    const fetcher = machineFetch({ client })
    const controller = new AbortController()
    const members = {
      body: 'data',
      cache: 'no-store',
      credentials: 'include',
      duplex: 'half',
      headers: { accept: 'application/json' },
      integrity: 'sha256-x',
      keepalive: true,
      method: 'POST',
      mode: 'cors',
      priority: 'high',
      redirect: 'manual',
      referrer: 'about:client',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
      window: null,
    }
    // Inherited members, as on a class instance or an Object.create init, are read like Fetch does.
    const init = Object.assign(Object.create(members), { operationId: 'attempt-1' })

    await fetcher(url, init)

    expect(contexts[0]).toMatchObject({ operationId: 'attempt-1', signal: controller.signal })
    expect(raw.mock.calls[0]?.[1]).toStrictEqual(members)
  })

  test.each<{ name: string; init: () => RequestInit; expected: Record<string, unknown> }>([
    {
      name: 'a Request',
      init: () => new Request(url, { method: 'POST', body: 'data', headers: { a: '1' } }),
      expected: { method: 'POST', headers: expect.any(Headers), body: expect.any(ReadableStream) },
    },
    {
      name: 'a class instance with accessors',
      init: () =>
        new (class {
          get method() {
            return 'PUT'
          }
          get headers() {
            return { b: '2' }
          }
        })() as RequestInit,
      expected: { method: 'PUT', headers: { b: '2' } },
    },
    {
      name: 'a plain init with extension fields',
      init: () => ({ method: 'POST', context: { autoSwap: false } }) as RequestInit,
      expected: { method: 'POST', context: { autoSwap: false } },
    },
    {
      name: 'an explicit null signal',
      init: () => ({ signal: null }),
      expected: { signal: null },
    },
  ])('keeps the fields of $name when removing operationId', async ({ init, expected }) => {
    const { client, contexts, raw } = paymentClient()
    const fetcher = machineFetch({ client })
    const request = Object.assign(init(), { operationId: 'attempt-1' })

    await fetcher(url, request)

    const forwarded = raw.mock.calls[0]?.[1] as Record<string, unknown>
    expect(contexts[0]?.operationId).toBe('attempt-1')
    expect(forwarded).toMatchObject(expected)
    expect(forwarded).not.toHaveProperty('operationId')
    expect(forwarded).not.toBe(request)
  })

  test('copies only the members an init sets when removing operationId', async () => {
    const { client, raw } = paymentClient()
    const fetcher = machineFetch({ client })

    await fetcher(url, { method: 'POST', operationId: 'attempt-1' })

    expect(raw.mock.calls[0]?.[1]).toStrictEqual({ method: 'POST' })
  })

  test('a removed operationId leaves a Request init sendable with its method and body', async () => {
    const { client, raw } = paymentClient()
    const fetcher = machineFetch({ client })
    const request = Object.assign(new Request(url, { method: 'POST', body: 'data' }), {
      operationId: 'attempt-1',
    })

    await fetcher(url, request)

    const sent = new Request(url, raw.mock.calls[0]?.[1])
    expect(sent.method).toBe('POST')
    expect(await sent.text()).toBe('data')
  })

  test.each<{ name: string; operationId: unknown }>([
    { name: 'an empty string', operationId: '' },
    { name: 'spaces', operationId: '   ' },
    { name: 'a newline', operationId: '\n' },
    { name: 'a number', operationId: 1 },
    { name: 'null', operationId: null },
    { name: 'an object', operationId: { toString: () => 'attempt' } },
  ])('rejects $name as the operationId before any request', async ({ operationId }) => {
    const { client, fetch } = paymentClient()
    const fetcher = machineFetch({ client })

    await expect(fetcher(url, { operationId: operationId as string })).rejects.toStrictEqual(
      invalidAttempt,
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  test('bypasses payment handling through raw fetch', async () => {
    const prepare = vi.fn(() => undefined)
    const { client, fetch, raw } = paymentClient()
    raw.mockResolvedValue(new Response('raw'))
    const fetcher = machineFetch({ client, funders: [{ name: 'source', prepare }] })

    expect(fetcher.raw).toBe(raw)
    expect(await (await fetcher.raw(url)).text()).toBe('raw')
    expect(fetch).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })

  test('exposes a frozen wrapper', () => {
    const fetcher = machineFetch({ client: paymentClient().client })

    expect(Object.keys(fetcher)).toEqual(['raw', 'dispose'])
    expect(Object.isFrozen(fetcher)).toBe(true)
  })

  test('dispose releases the binding and rejects later calls without touching it', async () => {
    const { client, dispose, fetch, raw } = paymentClient()
    const fetcher = machineFetch({ client })

    expect(fetcher.dispose()).toBeUndefined()
    expect(dispose).toHaveBeenCalledOnce()
    await expect(fetcher(url)).rejects.toStrictEqual(disposed)
    await expect(fetcher(url, { operationId: 'attempt-1' })).rejects.toStrictEqual(disposed)
    // A disposed wrapper rejects before validating the request.
    await expect(fetcher(url, { operationId: '' })).rejects.toStrictEqual(disposed)
    expect(fetch).not.toHaveBeenCalled()
    expect(raw).not.toHaveBeenCalled()
    expect(dispose).toHaveBeenCalledOnce()
  })

  test('disposes a binding without adapter state', async () => {
    const raw = vi.fn(async () => new Response())
    const fetch = vi.fn(raw)
    const fetcher = machineFetch({ client: { bind: () => ({ fetch, raw }) } })

    expect(fetcher.dispose()).toBeUndefined()
    await expect(fetcher(url)).rejects.toStrictEqual(disposed)
    expect(fetch).not.toHaveBeenCalled()
  })

  test('isolates observer failures and emits funding lifecycle events', async () => {
    const events: MachineFetchEvent[] = []
    const receipt = {
      status: 'available',
      network: requirement.network,
      asset: requirement.asset,
      amount: requirement.amount,
    } as const
    const fetcher = machineFetch({
      client: paymentClient().client,
      funders: [{ name: 'source', prepare: () => ({ funding: receipt }) }],
      ...observe((event) => {
        events.push(event)
        if (event.type === 'payment.challenge') throw new Error('observer failure')
      }),
    })

    await fetcher(url)
    await flush()

    expect(events.map((event) => event.type)).toEqual([
      'payment.challenge',
      'funding.complete',
      'payment.ready',
    ])
    expect(events[1]).toMatchObject({ funder: 'source', receipt })
  })

  test('emits failures and rethrows preparation errors', async () => {
    const events: MachineFetchEvent[] = []
    const failure = new Error('no funds')
    const fetcher = machineFetch({
      client: paymentClient().client,
      funders: [
        {
          name: 'source',
          prepare: () => {
            throw failure
          },
        },
      ],
      ...observe((event) => {
        events.push(event)
      }),
    })

    await expect(fetcher(url, { operationId: 'attempt-1' })).rejects.toBe(failure)
    await flush()
    expect(events).toMatchObject([
      { type: 'payment.challenge', operationId: 'attempt-1' },
      { type: 'payment.failed', operationId: 'attempt-1', error: failure },
    ])
  })

  test('continues past funders that cannot resolve the requirement', async () => {
    const skipped = vi.fn(() => undefined)
    const selected = vi.fn(() => undefined)
    const fetcher = machineFetch({
      client: paymentClient().client,
      funders: [
        { name: 'skip', resolve: () => undefined, prepare: skipped },
        { name: 'selected', prepare: selected },
      ],
    })

    await fetcher(url)

    expect(skipped).not.toHaveBeenCalled()
    expect(selected).toHaveBeenCalledOnce()
  })

  test('rejects a request whose signal is already aborted before funding', async () => {
    const reason = new Error('stop')
    const prepare = vi.fn(() => undefined)
    const { client, raw } = paymentClient()
    const fetcher = machineFetch({ client, funders: [{ name: 'source', prepare }] })

    await expect(fetcher(new Request(url, { signal: AbortSignal.abort(reason) }))).rejects.toBe(
      reason,
    )
    expect(prepare).not.toHaveBeenCalled()
    expect(raw).not.toHaveBeenCalled()
  })
})

describe('requestSignal', () => {
  const initSignal = new AbortController().signal
  const request = new Request(url, { signal: new AbortController().signal })
  const aborted = new Request(url, { signal: AbortSignal.abort() })

  test.each<{ name: string; input: RequestInfo | URL; init?: RequestInit; expected: AbortSignal }>([
    { name: 'a URL string without init', input: url, expected: neverAborted() },
    { name: 'a URL object', input: new URL(url), expected: neverAborted() },
    { name: 'init without a signal', input: url, init: {}, expected: neverAborted() },
    { name: 'an init signal', input: url, init: { signal: initSignal }, expected: initSignal },
    {
      name: 'an explicit null signal',
      input: url,
      init: { signal: null },
      expected: neverAborted(),
    },
    { name: 'a Request signal', input: request, expected: request.signal },
    {
      name: 'a Request with init lacking a signal',
      input: request,
      init: {},
      expected: request.signal,
    },
    {
      name: 'a Request with an undefined init signal',
      input: request,
      init: { signal: undefined } as unknown as RequestInit,
      expected: request.signal,
    },
    {
      name: 'an init signal over a Request signal',
      input: request,
      init: { signal: initSignal },
      expected: initSignal,
    },
    {
      name: 'an explicit null over an aborted Request signal',
      input: aborted,
      init: { signal: null },
      expected: neverAborted(),
    },
  ])('uses $name', ({ input, init, expected }) => {
    expect(requestSignal(input, init)).toBe(expected)
  })
})

describe('machineFetch options', () => {
  test('wraps a client with the given funders and payer', async () => {
    const { client, contexts } = paymentClient()
    const prepare = vi.fn(() => undefined)
    const payer = '0x1111111111111111111111111111111111111111'
    const fetcher = machineFetch({ client, funders: [{ name: 'wallet', prepare }], payer })

    const response = await fetcher(url)

    expect(await response.text()).toBe('ok')
    expect(prepare).toHaveBeenCalledOnce()
    expect(contexts[0]?.payer).toBe(payer)
  })

  test('accepts a client alone', async () => {
    const { client, raw } = paymentClient()
    await machineFetch({ client })(url)
    expect(raw).toHaveBeenCalledOnce()
  })

  const missing = new InvalidConfigurationError(
    'client must be a Payment.Client, such as MppxFetch.client(mppx) or X402Fetch.client(x402)',
  )
  test.each<{ name: string; options: unknown }>([
    { name: 'no options', options: undefined },
    { name: 'no client', options: { maxPayment: [] } },
    { name: 'a client passed in place of the options', options: paymentClient().client },
    { name: 'a client without bind', options: { client: {} } },
    { name: 'a non-object client', options: { client: 'mppx' } },
  ])('rejects $name', ({ options }) => {
    expect(() => machineFetch(options as never)).toThrow(missing)
  })
})
