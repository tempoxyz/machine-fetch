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
