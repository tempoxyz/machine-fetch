import { Challenge, Credential, Method, Errors as MppxErrors, z } from 'mppx'
import { Budget, Mppx, type Spend } from 'mppx/client'
import { describe, expect, test, vi } from 'vitest'
import {
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
  NoRouteError,
} from '../core/errors.js'
import { requirementKey } from '../core/validate.js'
import type { FundContext, Funder } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { mppxFunder, mppxRequirement } from './mppx.js'

const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const recipient = '0x0000000000000000000000000000000000000002'
const payer = '0x0000000000000000000000000000000000000001'

const challenge = Challenge.from({
  id: 'challenge-1',
  intent: 'charge',
  method: 'test',
  realm: 'api.example.com',
  request: { amount: '1000', currency: usdc, recipient, methodDetails: { chainId: 8453 } },
})

/** What mppx hands a funder for {@link challenge}. */
const requirement: Spend.Requirement = Object.freeze({
  protocol: 'mpp',
  method: 'test',
  intent: 'charge',
  network: 'eip155:8453',
  asset: usdc,
  amount: 1000n,
  recipient,
})

/** The machine-fetch requirement {@link requirement} converts to. */
const expected: PaymentRequirement = {
  protocol: 'mpp',
  method: 'test',
  intent: 'charge',
  network: 'eip155:8453',
  asset: usdc,
  amount: 1000n,
  recipient,
  resource: 'api.example.com',
}

/** A funder that records each call, matching only payments in `asset`. */
function recording(name: string, asset = usdc) {
  const calls: { requirement: PaymentRequirement; context: FundContext }[] = []
  const funder = {
    name,
    resolve: (requirement: PaymentRequirement) =>
      requirement.asset === asset ? requirement : undefined,
    prepare: vi.fn(async (requirement: PaymentRequirement, context: FundContext) => {
      calls.push({ requirement, context })
      return undefined
    }),
  } satisfies Funder
  return { funder, calls }
}

const context = (signal?: AbortSignal): Spend.Context =>
  Object.freeze({ challenge, ...(signal ? { signal } : {}) })

describe('mppxFunder options', () => {
  const funders = [recording('source').funder]

  test.each<{ name: string; options: unknown; message: string }>([
    {
      name: 'no options',
      options: undefined,
      message: 'MppxFunder.from options must be an object',
    },
    { name: 'an array', options: [], message: 'MppxFunder.from options must be an object' },
    { name: 'no funders', options: {}, message: 'funders must be a non-empty array' },
    {
      name: 'empty funders',
      options: { funders: [] },
      message: 'funders must be a non-empty array',
    },
    {
      name: 'funders that are not an array',
      options: { funders: funders[0] },
      message: 'funders must be a non-empty array',
    },
    {
      name: 'an empty payer',
      options: { funders, payer: ' ' },
      message: 'Payer must be a non-empty string',
    },
    {
      name: 'an operationId that is not a function',
      options: { funders, operationId: 'operation-1' },
      message: 'operationId must be a function',
    },
    {
      name: 'out-of-range slippage',
      options: { funders, maxSlippageBps: 10_001 },
      message: 'maxSlippageBps must be an integer from 0 to 10000',
    },
    {
      name: 'the removed nested policy',
      options: { funders, policy: {} },
      message:
        'The policy option was removed; pass maxPayment and the other policy fields directly',
    },
  ])('rejects $name', ({ options, message }) => {
    expect(() => mppxFunder(options as never)).toThrow(new InvalidConfigurationError(message))
  })

  test.each(['authorize', 'maxPayment', 'tokens'])(
    'rejects %s, which the mppx client enforces',
    (key) => {
      expect(() => mppxFunder({ funders, [key]: undefined } as never)).toThrow(
        new InvalidConfigurationError(
          `${key} is an mppx client option, which MppxFunder.from would ignore; pass it to Mppx.create or Fetch.from`,
        ),
      )
    },
  )

  test.each([
    'allowRepay',
    'onFundingComplete',
    'onPaymentComplete',
    'onPaymentFailed',
    'onPaymentReady',
    'onPaymentRequired',
  ])('rejects %s, which has no mppx funder equivalent', (key) => {
    expect(() => mppxFunder({ funders, [key]: () => undefined } as never)).toThrow(
      new InvalidConfigurationError(
        `${key} is not an MppxFunder.from option; mppx reports payments through its own events`,
      ),
    )
  })

  test('returns a frozen mppx funder', () => {
    const funder = mppxFunder({ funders })
    expect(Object.isFrozen(funder)).toBe(true)
    expect(Object.keys(funder)).toEqual(['fund'])
  })
})

describe('mppxFunder fund', () => {
  test('runs only the first funder that matches, with the converted requirement', async () => {
    const declining = recording('declining', '0x00000000000000000000000000000000000000cc')
    const first = recording('first')
    const second = recording('second')
    const signal = new AbortController().signal
    await expect(
      mppxFunder({
        funders: [declining.funder, first.funder, second.funder],
        payer,
        maxSlippageBps: 50,
      }).fund(requirement, context(signal)),
    ).resolves.toBeUndefined()
    expect(declining.calls).toEqual([])
    expect(second.calls).toEqual([])
    expect(first.calls).toHaveLength(1)
    const [call] = first.calls
    expect(call?.requirement).toEqual(expected)
    expect(call?.context).toEqual({
      operationId: expect.stringMatching(/^[\da-f-]{36}$/),
      signal,
      payer,
      policy: { sameCurrencyOnly: true, maxSlippageBps: 50, deadlineMs: 30_000 },
    })
    expect(Object.isFrozen(call?.context)).toBe(true)
  })

  test.each<{ name: string; configured: boolean }>([
    { name: 'a random operation ID per payment', configured: false },
    { name: 'the configured operation ID', configured: true },
  ])('funds under $name', async ({ configured }) => {
    const { funder, calls } = recording('source')
    let payment = 0
    const operationId = ({ challenge }: Spend.Context) => `op-${challenge.id}-${payment++}`
    const fund = mppxFunder({ funders: [funder], ...(configured ? { operationId } : {}) })
    await fund.fund(requirement, context())
    await fund.fund(requirement, context())
    const ids = calls.map((call) => call.context.operationId)
    if (configured) expect(ids).toEqual(['op-challenge-1-0', 'op-challenge-1-1'])
    else expect(new Set(ids).size).toBe(2)
    expect(calls.every((call) => call.context.payer === undefined)).toBe(true)
    expect(calls.every((call) => !call.context.signal.aborted)).toBe(true)
  })

  test('rejects an empty operation ID before funding', async () => {
    const { funder } = recording('source')
    await expect(
      mppxFunder({ funders: [funder], operationId: () => '' }).fund(requirement, context()),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('Operation ID must be a non-empty string'),
    )
    expect(funder.prepare).not.toHaveBeenCalled()
  })

  test('pays from the balance when no funder matches', async () => {
    const { funder } = recording('source', '0x00000000000000000000000000000000000000cc')
    await expect(mppxFunder({ funders: [funder] }).fund(requirement, context())).resolves.toBe(
      undefined,
    )
    expect(funder.prepare).not.toHaveBeenCalled()
  })

  test.each<{ name: string; requirement: Spend.Requirement; options?: object; error: Error }>([
    {
      name: 'a payment that is not a charge',
      requirement: { ...requirement, intent: 'session' },
      error: new InvalidPaymentError('Only charge payments can be checked against policy'),
    },
    {
      name: 'a funder that cannot enforce maxFundingSpend',
      requirement,
      options: { maxFundingSpend: [{ network: 'eip155:8453', asset: usdc, amount: 1n }] },
      error: new InvalidConfigurationError('Funder does not enforce maxFundingSpend'),
    },
  ])('rejects $name before funding', async ({ requirement, options, error }) => {
    const { funder } = recording('source')
    await expect(
      mppxFunder({ funders: [funder], ...options }).fund(requirement, context()),
    ).rejects.toStrictEqual(error)
    expect(funder.prepare).not.toHaveBeenCalled()
  })

  test('rejects a canceled payment before funding', async () => {
    const { funder } = recording('source')
    const controller = new AbortController()
    controller.abort(new Error('canceled'))
    await expect(
      mppxFunder({ funders: [funder] }).fund(requirement, context(controller.signal)),
    ).rejects.toThrow('canceled')
    expect(funder.prepare).not.toHaveBeenCalled()
  })

  test("propagates the funder's rejection", async () => {
    const refusal = new NoRouteError('No route can fund the payment')
    const funder: Funder = { name: 'source', prepare: () => Promise.reject(refusal) }
    await expect(mppxFunder({ funders: [funder] }).fund(requirement, context())).rejects.toBe(
      refusal,
    )
  })

  const reused = new LimitExceededError('Operation already funded a payment', {
    hint: 'Return a new operation ID from `operationId` for each payment.',
  })

  test('rejects a second payment under an operation ID that funded one', async () => {
    const { funder } = recording('source')
    const funded = mppxFunder({ funders: [funder], operationId: () => 'op' })
    await funded.fund(requirement, context())
    await expect(funded.fund(requirement, context())).rejects.toStrictEqual(reused)
    expect(funder.prepare).toHaveBeenCalledOnce()
  })

  test('lets a payment retry under an operation ID whose funding failed', async () => {
    const refusal = new NoRouteError('No route can fund the payment')
    const prepare = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValueOnce(undefined)
    const funded = mppxFunder({ funders: [{ name: 'source', prepare }], operationId: () => 'op' })
    await expect(funded.fund(requirement, context())).rejects.toBe(refusal)
    await expect(funded.fund(requirement, context())).resolves.toBe(undefined)
    expect(prepare).toHaveBeenCalledTimes(2)
  })

  test('rejects a concurrent payment under an operation ID that is funding one', async () => {
    let release = () => {}
    const prepare = vi.fn(
      () => new Promise<undefined>((resolve) => (release = () => resolve(undefined))),
    )
    const funded = mppxFunder({ funders: [{ name: 'source', prepare }], operationId: () => 'op' })
    const first = funded.fund(requirement, context())
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce())
    await expect(funded.fund(requirement, context())).rejects.toStrictEqual(reused)
    release()
    await first
  })

  test('forgets the oldest funded operation ID past 10,000', async () => {
    const { funder } = recording('source')
    let next = 0
    const funded = mppxFunder({ funders: [funder], operationId: () => `op-${next++}` })
    for (let i = 0; i <= 10_000; i++) await funded.fund(requirement, context())
    // Only the oldest is forgotten.
    next = 1
    await expect(funded.fund(requirement, context())).rejects.toStrictEqual(reused)
    next = 0
    await expect(funded.fund(requirement, context())).resolves.toBe(undefined)
    next = 10_000
    await expect(funded.fund(requirement, context())).rejects.toStrictEqual(reused)
  })

  test('rejects credential context from a funder, which mppx cannot use', async () => {
    const funder = { name: 'source', prepare: async () => ({ context: { swap: true } }) } as never
    await expect(
      mppxFunder({ funders: [funder] }).fund(requirement, context()),
    ).rejects.toStrictEqual(
      new InvalidConfigurationError('mppx funders cannot provide credential context'),
    )
  })

  test.each<{ name: string; abort?: boolean; expires?: string; now?: number; free: boolean }>([
    { name: 'a payment mppx goes on to sign', free: false },
    {
      name: 'a challenge that is still open',
      expires: '2026-01-01T00:00:00.000Z',
      now: Date.parse('2026-01-01T00:00:00.000Z') - 1,
      free: false,
    },
    {
      name: 'a challenge that expired during funding',
      expires: '2026-01-01T00:00:00.000Z',
      now: Date.parse('2026-01-01T00:00:00.001Z'),
      free: true,
    },
    {
      name: 'a challenge that expires as funding ends',
      expires: '2026-01-01T00:00:00.000Z',
      now: Date.parse('2026-01-01T00:00:00.000Z'),
      free: true,
    },
    { name: 'a challenge with a malformed expiry', expires: 'soon', free: true },
    { name: 'a request canceled during funding', abort: true, free: true },
  ])('after $name, a retry under the same operation ID funds: $free', async (row) => {
    const controller = new AbortController()
    const prepare = vi.fn(async () => {
      if (row.now !== undefined) vi.spyOn(Date, 'now').mockReturnValue(row.now)
      if (row.abort) controller.abort(new Error('canceled'))
      return undefined
    })
    const funded = mppxFunder({ funders: [{ name: 'source', prepare }], operationId: () => 'op' })
    const first = Object.freeze({
      challenge: { ...challenge, ...(row.expires === undefined ? {} : { expires: row.expires }) },
      signal: controller.signal,
    })
    try {
      if (row.abort) await expect(funded.fund(requirement, first)).rejects.toThrow('canceled')
      else await expect(funded.fund(requirement, first)).resolves.toBe(undefined)
    } finally {
      vi.restoreAllMocks()
    }
    const retry = funded.fund(requirement, context())
    if (row.free) await expect(retry).resolves.toBe(undefined)
    else await expect(retry).rejects.toStrictEqual(reused)
    expect(prepare).toHaveBeenCalledTimes(row.free ? 2 : 1)
  })

  test.each<{
    name: string
    requirement: Spend.Requirement
    challenge: Spend.Context['challenge']
  }>([
    {
      name: 'a leading-zero amount',
      requirement,
      challenge: { ...challenge, request: { ...challenge.request, amount: '01000' } },
    },
    {
      name: 'a non-canonical EVM network',
      requirement: { ...requirement, network: 'eip155:08453' },
      challenge,
    },
  ])('rejects $name before choosing an operation ID', async ({ requirement, challenge }) => {
    const { funder } = recording('source')
    const operationId = vi.fn(() => 'op')
    await expect(
      mppxFunder({ funders: [funder], operationId }).fund(requirement, { challenge }),
    ).rejects.toBeInstanceOf(InvalidPaymentError)
    expect(operationId).not.toHaveBeenCalled()
    expect(funder.prepare).not.toHaveBeenCalled()
  })

  test('gives the funder its own default deadline when policy leaves it unset', async () => {
    const { funder, calls } = recording('source')
    await mppxFunder({ funders: [{ ...funder, defaultDeadlineMs: 600_000 }] }).fund(
      requirement,
      context(),
    )
    expect(calls[0]?.context.policy.deadlineMs).toBe(600_000)
  })
})

describe('mppxRequirement', () => {
  test.each<{ name: string; requirement: Spend.Requirement; expected: PaymentRequirement }>([
    { name: 'a payment with a recipient', requirement, expected },
    {
      name: 'a payment without a recipient',
      requirement: { ...requirement, recipient: undefined },
      expected: { ...expected, recipient: undefined },
    },
    {
      name: 'a payment in a token mppx trusts',
      requirement: { ...requirement, currency: 'USD', decimals: 6 },
      expected: { ...expected, currency: 'USD', decimals: 6 },
    },
    {
      name: 'a payment with splits, which the amount already includes',
      requirement: { ...requirement, splits: [{ recipient: payer, amount: 10n }] },
      expected,
    },
    {
      name: 'an x402 payment',
      requirement: { ...requirement, protocol: 'x402', method: 'evm' },
      expected: { ...expected, protocol: 'x402', method: 'evm' },
    },
  ])('converts $name', ({ requirement, expected }) => {
    const converted = mppxRequirement({ requirement, challenge })
    expect(converted).toStrictEqual(
      Object.fromEntries(Object.entries(expected).filter(([, value]) => value !== undefined)),
    )
    expect(Object.isFrozen(converted)).toBe(true)
  })

  test.each<{ name: string; requirement?: Spend.Requirement; amount?: unknown; message: string }>([
    {
      name: 'an amount with a leading zero',
      amount: '01000',
      message: 'Payment amount must be a canonical non-negative integer string',
    },
    {
      name: 'an amount with a sign',
      amount: '+1000',
      message: 'Payment amount must be a canonical non-negative integer string',
    },
    {
      name: 'a challenge without an amount',
      amount: undefined,
      message: 'Payment amount must be a canonical non-negative integer string',
    },
    {
      name: 'an EVM network with a leading zero',
      requirement: { ...requirement, network: 'eip155:08453' },
      message: 'Payment network must be a canonical eip155:<chainId>',
    },
    {
      name: 'an EVM network without a chain ID',
      requirement: { ...requirement, network: 'eip155:' },
      message: 'Payment network must be a canonical eip155:<chainId>',
    },
  ])('rejects $name', (row) => {
    const converted = () =>
      mppxRequirement({
        requirement: row.requirement ?? requirement,
        challenge: 'amount' in row ? { ...challenge, request: { amount: row.amount } } : challenge,
      })
    expect(converted).toThrow(new InvalidPaymentError(row.message))
  })

  test.each([
    { name: 'a zero amount', amount: '0', network: 'eip155:8453' },
    { name: 'a network that is not EVM', amount: '1000', network: 'stripe' },
  ])('accepts $name', ({ amount, network }) => {
    expect(
      mppxRequirement({
        requirement: { ...requirement, network, amount: BigInt(amount) },
        challenge: { ...challenge, request: { ...challenge.request, amount } },
      }),
    ).toMatchObject({ network, amount: BigInt(amount) })
  })

  test('keys a payment by its terms and realm', () => {
    const other = Challenge.from({ ...challenge, realm: 'other.example.com' })
    expect(requirementKey({ requirement: mppxRequirement({ requirement, challenge }) })).not.toBe(
      requirementKey({ requirement: mppxRequirement({ requirement, challenge: other }) }),
    )
  })
})

const testMethod = Method.from({
  name: 'test',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({
      amount: z.string(),
      currency: z.string(),
      recipient: z.string(),
      methodDetails: z.object({ chainId: z.number() }),
    }),
  },
})

/** A real mppx client over a server that challenges unpaid requests and logs each step. */
function client(
  options: Readonly<{
    authorize?: Spend.Authorize
    funders: readonly Spend.Funder[]
    maxPayment: Spend.MaxPayment
  }>,
  log: string[],
) {
  const method = Method.toClient(testMethod, {
    async createCredential({ challenge }) {
      log.push('sign')
      return Credential.serialize({ challenge, payload: { token: 'paid' } })
    },
  })
  const fetch = async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Headers(init?.headers).has('Authorization')
      ? new Response('paid')
      : new Response(null, {
          status: 402,
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        })
  return Mppx.create({ ...options, methods: [method], fetch, polyfill: false })
}

describe('MppxFunder in an mppx client', () => {
  const asset = { network: 'eip155:8453', asset: usdc }
  const limit = [{ ...asset, amount: 1000n }]

  test('funds after mppx checks maxPayment and before it signs', async () => {
    const log: string[] = []
    const { funder, calls } = recording('source')
    funder.prepare.mockImplementation(async (requirement, context) => {
      log.push('fund')
      calls.push({ requirement, context })
      return undefined
    })
    const budget = Budget.create({ total: { network: 'eip155:8453', asset: usdc, amount: 5000n } })
    const mppx = client(
      { maxPayment: limit, authorize: budget, funders: [mppxFunder({ funders: [funder], payer })] },
      log,
    )
    const response = await mppx.fetch('https://api.example.com/data')
    expect(await response.text()).toBe('paid')
    expect(log).toEqual(['fund', 'sign'])
    expect(calls[0]?.requirement).toEqual(expected)
    expect(budget.spent().amount).toBe(1000n)
  })

  test('a funding failure stops signing and releases the budget', async () => {
    const log: string[] = []
    const refusal = new NoRouteError('No route can fund the payment')
    const budget = Budget.create({ total: { network: 'eip155:8453', asset: usdc, amount: 5000n } })
    const funder: Funder = { name: 'source', prepare: () => Promise.reject(refusal) }
    const mppx = client(
      { maxPayment: limit, authorize: budget, funders: [mppxFunder({ funders: [funder] })] },
      log,
    )
    await expect(mppx.fetch('https://api.example.com/data')).rejects.toBe(refusal)
    expect(log).toEqual([])
    expect(budget.remaining().amount).toBe(5000n)
  })

  test('a payment over maxPayment never reaches the funders', async () => {
    const log: string[] = []
    const { funder } = recording('source')
    const mppx = client(
      {
        maxPayment: [{ ...asset, amount: 999n }],
        funders: [mppxFunder({ funders: [funder] })],
      },
      log,
    )
    await expect(mppx.fetch('https://api.example.com/data')).rejects.toBeInstanceOf(
      MppxErrors.PaymentLimitExceededError,
    )
    expect(funder.prepare).not.toHaveBeenCalled()
    expect(log).toEqual([])
  })
})

describe('mppxFunder with a Zone', () => {
  const pathUsd = '0x20c0000000000000000000000000000000000000'
  /** A Tempo charge on `chainId` whose `methodDetails` add `details`. */
  const tempoCharge = (
    chainId: number,
    details: Readonly<Record<string, unknown>> | undefined,
    amount = '1000',
  ) => {
    const request = {
      amount,
      currency: pathUsd,
      recipient,
      ...(details === undefined ? {} : { methodDetails: { chainId, ...details } }),
    }
    const tempoRequirement: Spend.Requirement = {
      ...requirement,
      method: 'tempo',
      network: `eip155:${chainId}`,
      asset: pathUsd,
      amount: BigInt(amount),
    }
    return {
      requirement: tempoRequirement,
      context: Object.freeze({ challenge: { ...challenge, method: 'tempo', request } }),
    }
  }
  /** Whether the funder skips a charge on `chainId` accepting `zones`, running no funding. */
  async function skips(
    zone: object,
    chainId: number,
    details: Readonly<Record<string, unknown>> | undefined,
    amount?: string,
  ) {
    const { funder } = recording('source', pathUsd)
    const operationId = vi.fn(() => crypto.randomUUID())
    const charge = tempoCharge(chainId, details, amount)
    await mppxFunder({ funders: [funder], operationId, zone: zone as never }).fund(
      charge.requirement,
      charge.context,
    )
    return operationId.mock.calls.length === 0
  }
  const internal = { client: { chain: { id: 421_700_001, sourceId: 4217 } } }

  test.each<{ name: string; zone: unknown; message: string }>([
    {
      name: 'a zone that is not an object',
      zone: 'zone',
      message: 'zone.client must have a chain',
    },
    { name: 'a zone without a client', zone: {}, message: 'zone.client must have a chain' },
    {
      name: 'a client that is not an object',
      zone: { client: 'client' },
      message: 'zone.client must have a chain',
    },
    {
      name: 'a client without a chain',
      zone: { client: {} },
      message: 'zone.client must have a chain',
    },
    {
      name: 'a chain with a fractional ID',
      zone: { client: { chain: { id: 1.5 } } },
      message: 'zone.client must have a chain',
    },
    ...[421_700_000, 421_710_000, 1_424_310_000, 1_424_320_000, 4_217_000_006].map((id) => ({
      name: `chain ${id}, which names no Zone, without a zoneId`,
      zone: { client: { chain: { id, sourceId: 4217 } } },
      message: 'zone must have a Zone ID',
    })),
    {
      name: 'a zero Zone ID',
      zone: { client: { chain: { id: 2 ** 32 * 4217 } } },
      message: 'zone must have a Zone ID',
    },
    ...[0, -1, 1.5, 421_700_000, '1'].map((zoneId) => ({
      name: `zoneId ${zoneId}`,
      zone: { client: { chain: { id: 421_700_001 } }, zoneId },
      message: 'zone must have a Zone ID',
    })),
    {
      name: 'a Zone chain without a parent chain',
      zone: { client: { chain: { id: 4_217_000_006 } }, zoneId: 6 },
      message: 'zone must have a parent chain',
    },
    ...[1, 421_700_000, 421_710_000, 1_424_310_000, 1_424_320_000].map((id) => ({
      name: `chain ${id}, which names no parent chain, with a zoneId`,
      zone: { client: { chain: { id } }, zoneId: 5 },
      message: 'zone must have a parent chain',
    })),
    ...[0, 1.5, '4217'].map((sourceId) => ({
      name: `sourceId ${sourceId}`,
      zone: { client: { chain: { id: 421_700_001, sourceId } } },
      message: 'zone must have a parent chain',
    })),
  ])('rejects $name', ({ zone, message }) => {
    expect(() =>
      mppxFunder({ funders: [recording('source').funder], zone: zone as never }),
    ).toThrow(new InvalidConfigurationError(message))
  })

  test.each<{ name: string; zone: object; chainId: number; zoneId: number }>([
    {
      name: 'the first mainnet Zone chain',
      zone: { client: { chain: { id: 421_700_001 } } },
      chainId: 4217,
      zoneId: 1,
    },
    {
      name: 'the last mainnet Zone chain',
      zone: { client: { chain: { id: 421_709_999 } } },
      chainId: 4217,
      zoneId: 9_999,
    },
    {
      name: 'the first Moderato Zone chain',
      zone: { client: { chain: { id: 1_424_310_001 } } },
      chainId: 42_431,
      zoneId: 1,
    },
    {
      name: 'the last Moderato Zone chain',
      zone: { client: { chain: { id: 1_424_319_999 } } },
      chainId: 42_431,
      zoneId: 9_999,
    },
    {
      name: 'a chain ID that packs the parent chain',
      zone: { client: { chain: { id: 2 ** 32 * 4217 + 5 } } },
      chainId: 4217,
      zoneId: 5,
    },
    {
      name: 'the lowest packed chain ID, with its zoneId',
      zone: { client: { chain: { id: 2 ** 32 } }, zoneId: 7 },
      chainId: 1,
      zoneId: 7,
    },
    {
      name: "a viem Zone chain's sourceId and zoneId",
      zone: { client: { chain: { id: 4_217_000_006, sourceId: 42_431 } }, zoneId: 6 },
      chainId: 42_431,
      zoneId: 6,
    },
    {
      name: 'a sourceId and zoneId over the derived ones',
      zone: { client: { chain: { id: 421_700_001, sourceId: 42_431 } }, zoneId: 3 },
      chainId: 42_431,
      zoneId: 3,
    },
  ])('reads $name as Zone $zoneId on chain $chainId', async ({ zone, chainId, zoneId }) => {
    expect(await skips(zone, chainId, { zones: [zoneId] })).toBe(true)
    expect(await skips(zone, chainId, { zones: [zoneId + 1] })).toBe(false)
    expect(await skips(zone, chainId + 1, { zones: true })).toBe(false)
  })

  test.each<{
    name: string
    details: Readonly<Record<string, unknown>> | undefined
    amount?: string
    skipped: boolean
  }>([
    { name: 'accepts every Zone', details: { zones: true }, skipped: true },
    { name: 'lists the Zone', details: { zones: [2, 1] }, skipped: true },
    { name: 'lists other Zones', details: { zones: [2] }, skipped: false },
    { name: 'names Zones another way', details: { zones: 'all' }, skipped: false },
    { name: 'accepts no Zone', details: {}, skipped: false },
    { name: 'has no method details', details: undefined, skipped: false },
    { name: 'pays splits', details: { zones: true, splits: [] }, skipped: false },
    {
      name: 'allows only pull mode',
      details: { zones: true, supportedModes: ['pull'] },
      skipped: false,
    },
    {
      name: 'allows push mode',
      details: { zones: true, supportedModes: ['pull', 'push'] },
      skipped: true,
    },
    { name: 'asks for nothing', details: { zones: true }, amount: '0', skipped: false },
  ])('a Tempo charge that $name is skipped: $skipped', async ({ details, amount, skipped }) => {
    expect(await skips(internal, 4217, details, amount)).toBe(skipped)
  })

  test('funds a payment by another method on the parent chain', async () => {
    const { funder } = recording('source', pathUsd)
    const charge = tempoCharge(4217, { zones: true })
    await mppxFunder({ funders: [funder], zone: internal }).fund(
      { ...charge.requirement, method: 'evm' },
      charge.context,
    )
    expect(funder.prepare).toHaveBeenCalledOnce()
  })
})

describe('MppxFunder in an mppx client paid again on every retry', () => {
  test.each<{ maxPaymentRetries?: number; payments: number }>([
    { payments: 3 },
    { maxPaymentRetries: 1, payments: 1 },
  ])(
    'one request with maxPaymentRetries $maxPaymentRetries funds and signs $payments payments',
    async ({ maxPaymentRetries, payments }) => {
      const { funder } = recording('source')
      const signed: string[] = []
      let issued = 0
      const method = Method.toClient(testMethod, {
        async createCredential({ challenge }) {
          signed.push(challenge.id)
          return Credential.serialize({ challenge, payload: { token: 'paid' } })
        },
      })
      // Answers every request, paid or not, with a new challenge for the same terms.
      const fetch = async () =>
        new Response(null, {
          status: 402,
          headers: {
            'WWW-Authenticate': Challenge.serialize(
              Challenge.from({ ...challenge, id: `challenge-${++issued}` }),
            ),
          },
        })
      const mppx = Mppx.create({
        methods: [method],
        maxPayment: [{ network: 'eip155:8453', asset: usdc, amount: 1000n }],
        funders: [mppxFunder({ funders: [funder], payer })],
        fetch,
        polyfill: false,
        ...(maxPaymentRetries === undefined ? {} : { maxPaymentRetries }),
      })
      const response = await mppx.fetch('https://api.example.com/data')
      expect(response.status).toBe(402)
      expect(signed).toHaveLength(payments)
      expect(funder.prepare).toHaveBeenCalledTimes(payments)
    },
  )
})
