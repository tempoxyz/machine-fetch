import fc from 'fast-check'
import type { Address } from 'viem'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import { FundingError, InvalidConfigurationError } from '../core/errors.js'
import type { BoundedCrossChainQuote, CrossChainRequest } from '../interfaces/cross-chain.js'
import {
  type RelayApiQuote,
  type RelayProtocolLimits,
  type RelayProtocolRouteOptions,
  relayProtocolRoute,
} from './relay-protocol.js'

const account = '0x0000000000000000000000000000000000000001' as Address
const ousd = '0x0000000000000000000000000000000000000002' as Address
const recipient = '0x0000000000000000000000000000000000000003' as Address
const source = { ...tempoOusdAccount(account), asset: ousd }
const destination = baseUsdcAccount(recipient)
const sourceCurrency = { address: source.asset, chainId: source.chainId }
const destinationCurrency = { address: destination.asset, chainId: destination.chainId }
const request: CrossChainRequest = {
  amountOut: 100n,
  deadlineAt: 2_000_000_000_000,
  from: source,
  maxSlippageBps: 50,
  operationId: 'operation',
  signal: new AbortController().signal,
  to: destination,
}
const limits: RelayProtocolLimits = { maxAmountIn: 105n, fees: [], expiresAt: request.deadlineAt }

/** A valid quote whose steps set every typed field, plus provider-specific extras. */
function providerQuote(): RelayApiQuote {
  return {
    details: {
      currencyIn: { amount: '105', currency: sourceCurrency },
      currencyOut: { amount: '100', currency: destinationCurrency },
      recipient: destination.owner,
      sender: source.owner,
    },
    steps: [
      {
        id: 'deposit',
        kind: 'transaction',
        requestId: 'relay-request',
        depositAddress: recipient,
        items: [
          {
            status: 'incomplete',
            check: { endpoint: '/intents/status', method: 'GET' },
            data: { chainId: source.chainId, data: '0x', from: account, to: ousd, value: '0' },
          },
        ],
        extension: { provider: true },
      },
    ],
    protocol: { v2: { orderId: '0x01' } },
  }
}

type Path = readonly (string | number)[]

/** The valid quote with one nested field replaced; `undefined` deletes it. */
function quoteWith(path: Path, value: unknown): unknown {
  const copy = structuredClone(providerQuote()) as unknown as Record<string | number, unknown>
  let parent = copy
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>
  const last = path.at(-1) as string | number
  if (value === undefined) delete parent[last]
  else parent[last] = value
  return copy
}

/** Raw response text, for bodies that are not JSON. */
class Text {
  constructor(readonly value: string) {}
}

function response(body: unknown, status = 200): Response {
  return new Response(body instanceof Text ? body.value : JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status,
  })
}

function requestBody() {
  return {
    amount: '100',
    destinationChainId: 8453,
    destinationCurrency: destination.asset,
    enableTrueExactOutput: true,
    includeProtocolData: true,
    originChainId: 4217,
    originCurrency: ousd,
    recipient,
    refundTo: account,
    slippageTolerance: '50',
    tradeType: 'EXACT_OUTPUT',
    user: account,
  }
}

/** Callbacks that accept everything, with a provider returning `body`. */
function route(
  body: unknown = providerQuote(),
  overrides: Partial<RelayProtocolRouteOptions> = {},
) {
  const guarantees = vi.fn<NonNullable<RelayProtocolRouteOptions['guarantees']>>(() => limits)
  const submit = vi.fn<NonNullable<RelayProtocolRouteOptions['submit']>>(() => ({
    reference: 'transfer',
  }))
  const status = vi.fn<NonNullable<RelayProtocolRouteOptions['status']>>(() => ({
    status: 'completed',
  }))
  const relay = relayProtocolRoute({
    guarantees,
    submit,
    status,
    fetch: () => Promise.resolve(response(body)),
    ...overrides,
  })
  return { relay, guarantees, submit, status }
}

/** The saved bounded quote the funder would pass back to submit. */
function savedQuote(overrides: Readonly<Record<string, unknown>> = {}): BoundedCrossChainQuote {
  return {
    amountIn: 105n,
    amountOut: 100n,
    minAmountOut: 100n,
    reference: 'relay-request',
    data: providerQuote(),
    ...limits,
    ...overrides,
  } as BoundedCrossChainQuote
}

const error = (message: string) => new FundingError(message)
const missingCurrency = error('Relay Protocol quote is missing currency details')
const changedSourceAsset = error('Relay Protocol quote changed the source asset')
const changedDestinationAsset = error('Relay Protocol quote changed the destination asset')
const changedSourceAccount = error('Relay Protocol quote changed the source account')
const changedDestinationAccount = error('Relay Protocol quote changed the destination account')
const changedOutput = error('Relay Protocol quote changed the exact output amount')
const invalidInput = error('Relay Protocol quote has an invalid input amount')
const malformedSteps = error('Relay Protocol quote has malformed steps')
const missingRequestId = error('Relay Protocol quote has no request ID')
const mixedRequests = error('Relay Protocol quote steps belong to different requests')
const invalidLimits = error('Relay Protocol spending limits are invalid')

afterEach(() => vi.unstubAllGlobals())

describe('relayProtocolRoute', () => {
  test.each(['guarantees', 'submit'] as const)(
    'requires the %s callback without Viem clients',
    (callback) => {
      const options = {
        guarantees: () => limits,
        submit: () => ({ reference: 'transfer' }),
        [callback]: undefined,
      } as unknown as RelayProtocolRouteOptions
      expect(() => relayProtocolRoute(options)).toThrow(
        new InvalidConfigurationError(
          'Relay Protocol needs Viem clients, or guarantees and submit callbacks',
        ),
      )
    },
  )

  test.each(['guarantees', 'submit', 'status'] as const)(
    'rejects a non-function %s',
    (callback) => {
      const options = {
        guarantees: () => limits,
        submit: () => ({ reference: 'transfer' }),
        [callback]: 'callback',
      } as unknown as RelayProtocolRouteOptions
      expect(() => relayProtocolRoute(options)).toThrow(
        new InvalidConfigurationError('Relay Protocol callbacks must be functions'),
      )
    },
  )

  test('defaults status to Relay intent status without Viem clients', async () => {
    const fetch = vi.fn(() => Promise.resolve(response({ status: 'waiting' })))
    const relay = relayProtocolRoute({
      guarantees: () => limits,
      submit: () => ({ reference: 'transfer' }),
      fetch,
    })
    const { signal: _signal, ...saved } = request
    await expect(
      relay.status(
        {
          id: 'operation',
          route: relay.name,
          requirementKey: 'key',
          request: saved,
          quote: savedQuote(),
        },
        { signal: request.signal },
      ),
    ).resolves.toEqual({ status: 'pending' })
    expect(fetch).toHaveBeenCalledWith(
      'https://api.relay.link/intents/status/v3?requestId=relay-request',
      { signal: request.signal },
    )
    expect('balance' in relay).toBe(false)
  })

  test('keeps supplied callbacks over the Viem defaults', async () => {
    const { relay, guarantees, submit, status } = route(providerQuote(), { clients: {} })
    await relay.quote(request)
    await relay.submit({ quote: savedQuote(), request })
    const { signal: _signal, ...saved } = request
    await relay.status(
      {
        id: 'operation',
        route: relay.name,
        requirementKey: 'key',
        request: saved,
        quote: savedQuote(),
      },
      { signal: request.signal },
    )
    expect([guarantees, submit, status].map((callback) => callback.mock.calls.length)).toEqual([
      1, 1, 1,
    ])
    expect(typeof relay.balance).toBe('function')
  })

  test('calls fetch without a receiver', async () => {
    // Browser and Workers fetch throw unless called on the global or with no receiver.
    const fetch = function (this: unknown) {
      if (this !== undefined) throw new TypeError('Illegal invocation')
      return Promise.resolve(response(providerQuote()))
    } as typeof globalThis.fetch
    const { relay } = route(providerQuote(), { fetch })
    await expect(relay.quote(request)).resolves.toMatchObject({ reference: 'relay-request' })
  })

  test('rejects invalid Viem clients', () => {
    expect(() => route(providerQuote(), { clients: { 1: {} } as never })).toThrow(
      new InvalidConfigurationError(
        'Relay Protocol client for chain 1 must be a Viem client on that chain',
      ),
    )
  })

  test.each([
    { name: 'default', options: {}, expected: 'relay-protocol' },
    { name: 'custom', options: { name: 'relay-eu' }, expected: 'relay-eu' },
  ])('exposes a frozen bounded route with the $name name', ({ options, expected }) => {
    const { relay } = route(providerQuote(), options)
    expect(relay.name).toBe(expected)
    expect(relay.executionMode).toBe('bounded')
    expect(Object.isFrozen(relay)).toBe(true)
  })

  test.each([
    {
      name: 'default endpoint',
      options: {},
      url: 'https://api.relay.link/quote/v2',
      body: requestBody(),
    },
    {
      name: 'custom endpoint',
      options: { url: 'https://relay.example' },
      url: 'https://relay.example/quote/v2',
      body: requestBody(),
    },
    {
      name: 'custom endpoint with a trailing slash',
      options: { url: 'https://relay.example/' },
      url: 'https://relay.example/quote/v2',
      body: requestBody(),
    },
    {
      name: 'deposit address disabled',
      options: { useDepositAddress: false },
      url: 'https://api.relay.link/quote/v2',
      body: requestBody(),
    },
    {
      name: 'deposit address enabled',
      options: { useDepositAddress: true },
      url: 'https://api.relay.link/quote/v2',
      body: { ...requestBody(), strict: true, useDepositAddress: true },
    },
  ])('requests an exact-output quote: $name', async ({ options, url, body }) => {
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    await route(providerQuote(), { ...options, fetch: fetchQuote }).relay.quote(request)
    expect(fetchQuote).toHaveBeenCalledOnce()
    const [calledUrl, init] = fetchQuote.mock.calls[0] ?? []
    expect(calledUrl).toBe(url)
    expect({ ...init, body: JSON.parse(init?.body as string) }).toEqual({
      body,
      headers: { 'content-type': 'application/json' },
      method: 'POST',
      signal: request.signal,
    })
  })

  test('snapshots options and binds callbacks at construction', async () => {
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    const options = {
      fetch: fetchQuote,
      url: 'https://relay.example',
      reference: 'bound',
      guarantees: () => limits,
      submit(this: { reference: string }) {
        return { reference: this.reference }
      },
      status(this: { reference: string }) {
        return { status: 'completed' as const, reference: this.reference }
      },
    }
    const relay = relayProtocolRoute(options)
    options.url = 'https://other.example'
    options.guarantees = () => {
      throw new Error('replaced')
    }
    const quoted = await relay.quote(request)
    expect(fetchQuote.mock.calls[0]?.[0]).toBe('https://relay.example/quote/v2')
    await expect(relay.submit({ quote: quoted, request })).resolves.toEqual({ reference: 'bound' })
    const { signal, ...saved } = request
    const operation = {
      id: 'operation',
      route: relay.name,
      requirementKey: 'key',
      request: saved,
      quote: quoted,
    }
    expect(await relay.status(operation, { signal })).toEqual({
      status: 'completed',
      reference: 'bound',
    })
  })

  test('quotes a bounded, frozen quote from the provider and the guarantees callback', async () => {
    const fees = [
      {
        network: source.network,
        asset: '0x0000000000000000000000000000000000000000',
        amount: 2n,
        kind: 'gas' as const,
        includedInAmountIn: false,
      },
    ]
    const { relay, guarantees } = route()
    guarantees.mockReturnValue({ maxAmountIn: 106n, fees, expiresAt: 1_999_999_999_000 })
    const quoted = await relay.quote(request)
    expect(quoted).toStrictEqual({
      amountIn: 105n,
      data: providerQuote(),
      reference: 'relay-request',
      amountOut: 100n,
      minAmountOut: 100n,
      maxAmountIn: 106n,
      fees,
      expiresAt: 1_999_999_999_000,
    })
    expect(Object.isFrozen(quoted)).toBe(true)
    expect(Object.isFrozen(quoted.data)).toBe(true)
    expect(Object.isFrozen(quoted.fees)).toBe(true)
    expect(guarantees).toHaveBeenCalledExactlyOnceWith({ quote: providerQuote(), request })
    expect(Object.isFrozen(guarantees.mock.calls[0]?.[0].quote.details)).toBe(true)
  })

  test('submits the revalidated saved quote with its validated limits', async () => {
    const { relay, submit } = route()
    const data = providerQuote()
    await expect(
      relay.submit({ quote: savedQuote({ data, maxAmountIn: 106n }), request }),
    ).resolves.toEqual({ reference: 'transfer' })
    const input = submit.mock.calls[0]?.[0]
    expect(input).toStrictEqual({
      quote: providerQuote(),
      limits: { ...limits, maxAmountIn: 106n },
      request,
    })
    expect(Object.isFrozen(input?.quote)).toBe(true)
    expect(Object.isFrozen(input?.limits)).toBe(true)
    expect(Object.isFrozen(data)).toBe(false)
  })

  test.each([
    { name: 'a saved', save: true },
    { name: 'no', save: false },
  ])(
    'names a custom submission by Relay request ID for the default status, with $name reference callback',
    async ({ save }) => {
      const saved: string[] = []
      const saveReference = vi.fn(async (reference: string) => {
        saved.push(reference)
      })
      const submit = vi.fn<NonNullable<RelayProtocolRouteOptions['submit']>>(() => {
        if (save) expect(saved).toHaveLength(1)
        return { reference: 'custody-transfer' }
      })
      const { relay } = route(providerQuote(), { submit, status: undefined })
      const result = await relay.submit({
        quote: savedQuote(),
        request,
        ...(save ? { saveReference } : {}),
      })
      expect(result.reference).not.toBe('custody-transfer')
      expect(submit).toHaveBeenCalledOnce()
      if (save) expect(saved).toStrictEqual([result.reference])
    },
  )

  test('leaves the reference a custom submit returns for a custom status', async () => {
    const saveReference = vi.fn(async () => undefined)
    const submit = vi.fn<NonNullable<RelayProtocolRouteOptions['submit']>>(() => ({
      reference: 'custody-transfer',
    }))
    const { relay } = route(providerQuote(), { submit })
    await expect(
      relay.submit({ quote: savedQuote(), request, saveReference }),
    ).resolves.toStrictEqual({ reference: 'custody-transfer' })
    expect(saveReference).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'equal to', maxAmountIn: 105n, submitted: true },
    { name: 'below', maxAmountIn: 104n, submitted: false },
  ])(
    'submits only when the provider input is within its maximum: $name',
    async ({ maxAmountIn, submitted }) => {
      const { relay, submit } = route()
      const result = relay.submit({ quote: savedQuote({ maxAmountIn }), request })
      if (submitted) await expect(result).resolves.toEqual({ reference: 'transfer' })
      else
        await expect(result).rejects.toStrictEqual(
          error('Relay Protocol quote exceeds its maximum input'),
        )
      expect(submit).toHaveBeenCalledTimes(submitted ? 1 : 0)
    },
  )

  const invalidLimitFields: readonly Readonly<Record<string, unknown>>[] = [
    { maxAmountIn: undefined },
    { maxAmountIn: 105 },
    { fees: undefined },
    { fees: { length: 0 } },
    { expiresAt: undefined },
    { expiresAt: 1.5 },
    { expiresAt: 2_000_000_000_000n },
  ]

  test.each<unknown>([
    undefined,
    null,
    5,
    ...invalidLimitFields.map((fields) => ({ ...limits, ...fields })),
  ])('rejects guarantees returning %o', async (value) => {
    const guarantees = (() => value) as unknown as RelayProtocolRouteOptions['guarantees']
    await expect(route(providerQuote(), { guarantees }).relay.quote(request)).rejects.toStrictEqual(
      invalidLimits,
    )
  })

  test.each(invalidLimitFields)('rejects submitting a saved quote with %o', async (fields) => {
    const { relay, submit } = route()
    await expect(relay.submit({ quote: savedQuote(fields), request })).rejects.toStrictEqual(
      invalidLimits,
    )
    expect(submit).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'foreign', data: {}, error: missingCurrency },
    { name: 'missing', data: undefined, error: error('Relay Protocol quote must be an object') },
    { name: 'changed', data: quoteWith(['details', 'sender'], ousd), error: changedSourceAccount },
  ])('revalidates a $name saved quote before submission', async ({ data, error }) => {
    const { relay, submit } = route()
    await expect(relay.submit({ quote: savedQuote({ data }), request })).rejects.toStrictEqual(
      error,
    )
    expect(submit).not.toHaveBeenCalled()
  })

  test('does not submit after cancellation', async () => {
    const { relay, submit } = route()
    const reason = new Error('stopped')
    await expect(
      relay.submit({
        quote: savedQuote(),
        request: { ...request, signal: AbortSignal.abort(reason) },
      }),
    ).rejects.toBe(reason)
    expect(submit).not.toHaveBeenCalled()
  })

  test('uses global fetch by default', async () => {
    const fetchQuote = vi.fn<typeof fetch>(() => Promise.resolve(response(providerQuote())))
    vi.stubGlobal('fetch', fetchQuote)
    const relay = relayProtocolRoute({
      guarantees: () => limits,
      submit: () => ({ reference: 'transfer' }),
      status: () => ({ status: 'completed' }),
    })
    await expect(relay.quote(request)).resolves.toMatchObject({ amountIn: 105n })
    expect(fetchQuote).toHaveBeenCalledExactlyOnceWith(
      'https://api.relay.link/quote/v2',
      expect.objectContaining({ method: 'POST' }),
    )
  })
})

describe('provider quote parsing', () => {
  test.each<{ name: string; quote: unknown; amountIn?: bigint; reference?: string }>([
    {
      name: 'case-insensitive addresses',
      quote: quoteWith(['details'], {
        ...providerQuote().details,
        currencyIn: {
          amount: '105',
          currency: { ...sourceCurrency, address: ousd.toUpperCase().replace('0X', '0x') },
        },
        currencyOut: {
          amount: '100',
          currency: { ...destinationCurrency, address: destination.asset.toLowerCase() },
        },
        sender: account.toLowerCase(),
        recipient: recipient.toLowerCase(),
      }),
    },
    {
      name: 'the minimum input amount',
      quote: quoteWith(['details', 'currencyIn', 'amount'], '1'),
      amountIn: 1n,
    },
    {
      name: 'every step and the quote sharing a request ID',
      quote: quoteWith(['steps'], [{ requestId: 'deposit' }, { requestId: 'deposit' }]),
      reference: 'deposit',
    },
    {
      name: 'an approval step without a request ID',
      quote: quoteWith(['steps'], [{ id: 'approve' }, { requestId: 'deposit' }]),
      reference: 'deposit',
    },
    {
      name: 'a later step without a request ID',
      quote: quoteWith(['steps'], [{ requestId: 'deposit' }, { id: 'check' }]),
      reference: 'deposit',
    },
    {
      name: 'a matching quote-level request ID',
      quote: quoteWith(['requestId'], 'relay-request'),
    },
    {
      name: 'steps with only optional fields absent',
      quote: quoteWith(
        ['steps'],
        [{ requestId: 'relay-request', items: [{}, { check: {}, data: {} }] }],
      ),
    },
    { name: 'no items', quote: quoteWith(['steps', 0, 'items'], []) },
    { name: 'unknown provider fields', quote: quoteWith(['details', 'rate'], '1.05') },
  ])(
    'accepts a valid quote with $name',
    async ({ quote, amountIn = 105n, reference = 'relay-request' }) => {
      const { relay, guarantees } = route(quote)
      await expect(relay.quote(request)).resolves.toMatchObject({
        amountIn,
        reference,
        data: quote,
      })
      expect(guarantees).toHaveBeenCalledOnce()
    },
  )

  const shapeFields: readonly { path: Path; value: unknown }[] = [
    ...['id', 'kind', 'requestId', 'depositAddress'].map((field) => ({
      path: ['steps', 0, field],
      value: 1,
    })),
    ...[{}, 'items', [null], [5], [[]]].map((value) => ({ path: ['steps', 0, 'items'], value })),
    { path: ['steps', 0, 'items', 0, 'status'], value: 1 },
    ...['check', [], null].map((value) => ({ path: ['steps', 0, 'items', 0, 'check'], value })),
    { path: ['steps', 0, 'items', 0, 'check', 'endpoint'], value: 1 },
    { path: ['steps', 0, 'items', 0, 'check', 'method'], value: 1 },
    ...['data', []].map((value) => ({ path: ['steps', 0, 'items', 0, 'data'], value })),
    { path: ['steps', 0, 'items', 0, 'data', 'chainId'], value: '4217' },
    ...['data', 'from', 'to', 'value'].map((field) => ({
      path: ['steps', 0, 'items', 0, 'data', field],
      value: 1,
    })),
    ...[null, {}, 'steps', 5].map((value) => ({ path: ['steps'], value })),
    ...[null, 5, 'step', []].map((value) => ({ path: ['steps', 0], value })),
  ]

  test.each<{ name: string; quote: unknown; error: FundingError }>([
    ...[null, [], 'quote', 5].map((quote) => ({
      name: `body ${JSON.stringify(quote)}`,
      quote,
      error: error('Relay Protocol quote must be an object'),
    })),
    ...[undefined, null, [], 'details'].map((value) => ({
      name: `details ${JSON.stringify(value)}`,
      quote: quoteWith(['details'], value),
      error: missingCurrency,
    })),
    ...(['currencyIn', 'currencyOut'] as const).flatMap((side) =>
      [undefined, null, 'amount'].flatMap((value) => [
        {
          name: `${side} ${JSON.stringify(value)}`,
          quote: quoteWith(['details', side], value),
          error: missingCurrency,
        },
        {
          name: `${side} currency ${JSON.stringify(value)}`,
          quote: quoteWith(['details', side, 'currency'], value),
          error: missingCurrency,
        },
      ]),
    ),
    ...(
      [
        ['currencyIn', changedSourceAsset],
        ['currencyOut', changedDestinationAsset],
      ] as const
    ).flatMap(([side, failure]) =>
      [
        { field: 'chainId', value: 1 },
        {
          field: 'chainId',
          value: String(side === 'currencyIn' ? source.chainId : destination.chainId),
        },
        { field: 'address', value: side === 'currencyIn' ? destination.asset : ousd },
        { field: 'address', value: undefined },
        { field: 'address', value: 2 },
        { field: 'address', value: [side === 'currencyIn' ? ousd : destination.asset] },
      ].map(({ field, value }) => ({
        name: `${side} ${field} ${JSON.stringify(value)}`,
        quote: quoteWith(['details', side, 'currency', field], value),
        error: failure,
      })),
    ),
    ...(
      [
        ['sender', changedSourceAccount],
        ['recipient', changedDestinationAccount],
      ] as const
    ).flatMap(([field, failure]) =>
      [ousd, undefined, 1, [field === 'sender' ? account : recipient]].map((value) => ({
        name: `${field} ${JSON.stringify(value)}`,
        quote: quoteWith(['details', field], value),
        error: failure,
      })),
    ),
    ...['99', '101', '0100', ' 100', '1e2', undefined, 100].map((amount) => ({
      name: `output amount ${JSON.stringify(amount)}`,
      quote: quoteWith(['details', 'currencyOut', 'amount'], amount),
      error: changedOutput,
    })),
    ...[
      undefined,
      '',
      'zero',
      '0',
      '00',
      '0105',
      '-1',
      '1.5',
      '0x69',
      'x105',
      '105x',
      ' 105',
      105,
    ].map((amount) => ({
      name: `input amount ${JSON.stringify(amount)}`,
      quote: quoteWith(['details', 'currencyIn', 'amount'], amount),
      error: invalidInput,
    })),
    ...shapeFields.map(({ path, value }) => ({
      name: `${path.join('.')} ${JSON.stringify(value)}`,
      quote: quoteWith(path, value),
      error: malformedSteps,
    })),
    ...[undefined, [], [{}], [{ requestId: '' }]].map((steps) => ({
      name: `steps ${JSON.stringify(steps)}`,
      quote: quoteWith(['steps'], steps),
      error: missingRequestId,
    })),
    ...[
      [{ requestId: 'relay-request' }, { requestId: 'other' }],
      [{ requestId: '' }, { requestId: 'relay-request' }],
    ].map((steps) => ({
      name: `steps ${JSON.stringify(steps)}`,
      quote: quoteWith(['steps'], steps),
      error: mixedRequests,
    })),
    {
      name: 'another quote-level request ID',
      quote: quoteWith(['requestId'], 'other'),
      error: mixedRequests,
    },
  ])('rejects $name', async ({ quote, error }) => {
    const { relay, guarantees } = route(quote)
    await expect(relay.quote(request)).rejects.toStrictEqual(error)
    expect(guarantees).not.toHaveBeenCalled()
  })

  test.each([400, 429, 503])('rejects HTTP %i quote responses', async (status) => {
    const guarantees = vi.fn(() => limits)
    const failed = relayProtocolRoute({
      guarantees,
      submit: () => ({ reference: 'transfer' }),
      status: () => ({ status: 'completed' }),
      fetch: () => Promise.resolve(response(providerQuote(), status)),
    })
    await expect(failed.quote(request)).rejects.toStrictEqual(
      error(`Relay Protocol quote request failed with HTTP ${status}`),
    )
    expect(guarantees).not.toHaveBeenCalled()
  })

  test('rejects a response that is not JSON, preserving the parse failure', async () => {
    const failure = await Promise.resolve(route(new Text('{broken')).relay.quote(request)).catch(
      (cause: unknown) => cause,
    )
    expect(failure).toStrictEqual(
      new FundingError('Relay Protocol quote response is not JSON', {
        cause: (failure as Error).cause,
      }),
    )
    expect((failure as Error).cause).toBeInstanceOf(SyntaxError)
  })

  /** Replaces one field of a valid quote, at any depth, with arbitrary JSON. */
  const mutated = fc
    .tuple(
      fc.constantFrom<Path>(
        [],
        ['details'],
        ['details', 'currencyIn'],
        ['details', 'currencyIn', 'amount'],
        ['details', 'currencyIn', 'currency'],
        ['details', 'currencyIn', 'currency', 'address'],
        ['details', 'currencyIn', 'currency', 'chainId'],
        ['details', 'currencyOut'],
        ['details', 'currencyOut', 'amount'],
        ['details', 'currencyOut', 'currency', 'address'],
        ['details', 'sender'],
        ['details', 'recipient'],
        ['steps'],
        ['steps', 0],
        ['steps', 0, 'requestId'],
        ['steps', 0, 'items'],
        ['steps', 0, 'items', 0],
        ['steps', 0, 'items', 0, 'check'],
        ['steps', 0, 'items', 0, 'data'],
        ['steps', 0, 'items', 0, 'data', 'chainId'],
      ),
      fc.jsonValue(),
    )
    .map(([path, value]) => (path.length === 0 ? value : quoteWith(path, value)))

  test('every JSON response either parses into a validated quote or fails with FundingError', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.jsonValue(),
          mutated,
          fc.string().map((text) => new Text(text)),
        ),
        async (body) => {
          const { relay } = route(body)
          const outcome = await Promise.resolve(relay.quote(request)).then(
            (quote) => ({ quote }),
            (error: unknown) => ({ error }),
          )
          if ('error' in outcome) {
            expect(outcome.error).toBeInstanceOf(FundingError)
            return
          }
          const { details } = outcome.quote.data as RelayApiQuote
          expect(outcome.quote.amountIn).toBe(BigInt(details.currencyIn.amount))
          expect(details.currencyOut.amount).toBe('100')
          expect(outcome.quote.reference).toEqual(expect.any(String))
          // A parsed quote also passes revalidation before submission.
          await expect(
            relay.submit({
              quote: { ...outcome.quote, maxAmountIn: outcome.quote.amountIn },
              request,
            }),
          ).resolves.toEqual({ reference: 'transfer' })
        },
      ),
      { numRuns: 300 },
    )
  })

  test('every saved quote either submits or fails with FundingError', async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.jsonValue(), mutated), async (data) => {
        const { relay, submit } = route()
        const outcome = await Promise.resolve(
          relay.submit({ quote: savedQuote({ data }), request }),
        ).then(
          () => undefined,
          (error: unknown) => error,
        )
        if (outcome === undefined) expect(submit).toHaveBeenCalledOnce()
        else {
          expect(outcome).toBeInstanceOf(FundingError)
          expect(submit).not.toHaveBeenCalled()
        }
      }),
      { numRuns: 300 },
    )
  })
})

describe('provider fees', () => {
  const fee = (amount: string, currency: unknown = sourceCurrency) => ({ amount, currency })
  const provider = (amount: bigint) => ({
    kind: 'provider',
    network: source.network,
    asset: ousd,
    amount,
    includedInAmountIn: true,
  })
  const gas = {
    kind: 'gas' as const,
    network: source.network,
    asset: ousd,
    amount: 2n,
    includedInAmountIn: false,
  }

  test.each<{ name: string; fees: unknown; expected: readonly bigint[] }>([
    { name: 'no fee breakdown', fees: undefined, expected: [] },
    {
      name: 'relayer and app fees, in that order',
      fees: { app: fee('2'), relayer: fee('3') },
      expected: [3n, 2n],
    },
    {
      // Relay's relayerGas and relayerService itemize relayer again; gas is the source's own.
      name: 'the parts of the relayer fee and source gas ignored',
      fees: {
        gas: fee('9', { address: '0x0000000000000000000000000000000000000000', chainId: 4217 }),
        relayer: fee('3'),
        relayerGas: fee('1'),
        relayerService: fee('2'),
        subsidized: fee('1'),
      },
      expected: [3n],
    },
    {
      name: 'zero fees dropped, whatever their currency',
      fees: { relayer: fee('0'), app: fee('0', destinationCurrency) },
      expected: [],
    },
    {
      name: 'a negative relayer fee, a rebate, dropped like zero',
      fees: { relayer: fee('-3'), app: fee('2') },
      expected: [2n],
    },
    {
      name: 'fees taking the whole input, in a differently cased address',
      fees: {
        relayer: fee('105', { ...sourceCurrency, address: ousd.toUpperCase().replace('0X', '0x') }),
      },
      expected: [105n],
    },
  ])('declares $name inside the input', async ({ fees, expected }) => {
    const { relay, guarantees } = route(quoteWith(['fees'], fees))
    guarantees.mockReturnValue({ ...limits, fees: [gas] })
    const quoted = (await relay.quote(request)) as BoundedCrossChainQuote
    expect(quoted.fees).toStrictEqual([gas, ...expected.map(provider)])
  })

  test.each<{ name: string; fees: unknown; message: string }>([
    ...[null, [], 'fees', 5].map((fees) => ({
      name: `fees ${JSON.stringify(fees)}`,
      fees,
      message: 'Relay Protocol quote fees are malformed',
    })),
    ...[
      null,
      '5',
      { amount: '5' },
      { amount: '5', currency: 'ousd' },
      fee('05'),
      fee('-0'),
      fee('-01'),
      fee('--1'),
      fee('1.5'),
      fee(''),
      { amount: 5, currency: sourceCurrency },
    ].map((relayer) => ({
      name: `relayer ${JSON.stringify(relayer)}`,
      fees: { relayer },
      message: 'Relay Protocol relayer fee is malformed',
    })),
    {
      name: 'an app fee on another chain',
      fees: { app: fee('1', { ...sourceCurrency, chainId: 8453 }) },
      message: 'Relay Protocol app fee is not in the source asset',
    },
    {
      name: 'a relayer fee in another asset',
      fees: { relayer: fee('1', destinationCurrency) },
      message: 'Relay Protocol relayer fee is not in the source asset',
    },
    {
      name: 'a relayer fee without an address',
      fees: { relayer: fee('1', { chainId: source.chainId }) },
      message: 'Relay Protocol relayer fee is not in the source asset',
    },
    {
      name: 'fees above the input',
      fees: { relayer: fee('100'), app: fee('6') },
      message: 'Relay Protocol fees exceed the quoted input',
    },
  ])('rejects $name', async ({ fees, message }) => {
    const { relay, guarantees } = route(quoteWith(['fees'], fees))
    await expect(relay.quote(request)).rejects.toStrictEqual(error(message))
    expect(guarantees).not.toHaveBeenCalled()
  })

  test('revalidates the saved fees before submitting', async () => {
    const { relay, submit } = route()
    const data = quoteWith(['fees'], { relayer: fee('106') })
    await expect(relay.submit({ quote: savedQuote({ data }), request })).rejects.toStrictEqual(
      error('Relay Protocol fees exceed the quoted input'),
    )
    expect(submit).not.toHaveBeenCalled()
  })
})
