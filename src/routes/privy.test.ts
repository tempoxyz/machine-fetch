import fc from 'fast-check'
import type { Address } from 'viem'
import { defineToken } from 'viem/tokens'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { baseUsdcAccount, tempoOusdAccount } from '../../test/fixtures/accounts.js'
import {
  FundingError,
  FundingRecoveryError,
  InvalidConfigurationError,
  NoRouteError,
} from '../core/errors.js'
import { crossChainFunder } from '../funders/cross-chain.js'
import { evmFunder } from '../funders/evm.js'
import type {
  CrossChainOperation,
  CrossChainRequest,
  EstimatedCrossChainQuote,
  EvmClient,
  EvmExecuteRequest,
  EvmQuoteRequest,
} from '../interfaces/evm.js'
import type { FundContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { memoryStore } from '../stores/memory.js'
import {
  type PrivyAction,
  type PrivyClient,
  type PrivyQuoteResponse,
  type PrivyRouteOptions,
  privyCrossChainRoute,
  privyEvmRoute,
} from './privy.js'

const signal = new AbortController().signal

const walletAddress = '0x0000000000000000000000000000000000000001' as Address
const inputAddress = '0x0000000000000000000000000000000000000002' as Address
const outputAddress = '0x0000000000000000000000000000000000000003' as Address
const otherAddress = '0x0000000000000000000000000000000000000004' as Address
const wallet = { id: 'wallet-id', address: walletAddress }
const policy: FundContext['policy'] = {
  sameCurrencyOnly: true,
  maxSlippageBps: 50,
  deadlineMs: 30_000,
}
const now = 1_900_000_000

const quoteMismatch = 'Privy quote does not match the requested exact output'
const invalidExpiry = 'Privy quote expiry is invalid'
const actionMismatch = 'Privy action does not match the funding operation'
const identityMismatch = 'Privy action does not match the configured wallet or action ID'
const walletMismatch = 'Privy wallet does not match the funding account'
const invalidAction = 'Invalid Privy wallet action'
const deadlineExpired = 'Privy swap deadline expired before execution'
const operationId = 'attempt-1'

function invalidConfiguration(message: string): InvalidConfigurationError {
  return new InvalidConfigurationError(message)
}

/** Funds may have moved for the attempt; `reference` is set once Privy returned a valid action. */
function recovery(cause: unknown, reference?: string): FundingRecoveryError {
  return new FundingRecoveryError(operationId, {
    cause,
    ...(reference === undefined ? {} : { reference }),
  })
}

afterEach(() => {
  vi.useRealTimers()
})

function action(overrides: Partial<PrivyAction> = {}): PrivyAction {
  return {
    id: 'action-id',
    type: 'swap',
    status: 'succeeded',
    wallet_id: wallet.id,
    caip2: 'eip155:8453',
    input_token: inputAddress,
    output_token: outputAddress,
    input_amount: '52',
    output_amount: '100',
    ...overrides,
  }
}

function quote(overrides: Partial<PrivyQuoteResponse> = {}): PrivyQuoteResponse {
  return {
    caip2: 'eip155:8453',
    input_token: inputAddress,
    output_token: outputAddress,
    input_amount: '50',
    est_output_amount: '100',
    minimum_output_amount: '100',
    ...overrides,
  }
}

/** Provider responses are untrusted, so tables also cover fields with the wrong type. */
function raw<value>(base: value, overrides: Readonly<Record<string, unknown>>): value {
  return { ...base, ...overrides } as value
}

function mockPrivy(
  options: Readonly<{
    quote?: PrivyQuoteResponse
    execute?: PrivyAction
    status?: PrivyAction
  }> = {},
) {
  const quoteCall = vi.fn(async () => options.quote ?? quote())
  const execute = vi.fn(async () => options.execute ?? action({ status: 'pending' }))
  const get = vi.fn(async () => options.status ?? action())
  const client: PrivyClient = {
    wallets: () => ({ swaps: () => ({ quote: quoteCall, execute }), actions: { get } }),
  }
  return { client, execute, get, quote: quoteCall }
}

function swap(client: PrivyClient, overrides: Partial<Omit<PrivyRouteOptions, 'client'>> = {}) {
  return privyEvmRoute({ client, wallet, ...overrides })
}

function quoteRequest(overrides: Partial<EvmQuoteRequest> = {}): EvmQuoteRequest {
  return {
    account: walletAddress,
    operationId,
    amountOut: 100n,
    chainId: 8453,
    client: {} as EvmClient,
    deadlineAt: Date.now() + 30_000,
    maxSlippageBps: 100,
    signal: new AbortController().signal,
    tokenIn: { address: inputAddress, decimals: 6 },
    tokenOut: { address: outputAddress, decimals: 6 },
    ...overrides,
  }
}

function execRequest(overrides: Partial<EvmExecuteRequest> = {}): EvmExecuteRequest {
  return { ...quoteRequest(), quote: { amountIn: 50n }, maxAmountIn: 51n, ...overrides }
}

function relayRequest(overrides: Partial<CrossChainRequest> = {}): CrossChainRequest {
  const from = { ...tempoOusdAccount(walletAddress), asset: inputAddress }
  const to = baseUsdcAccount(walletAddress)
  return {
    amountOut: 100n,
    deadlineAt: Date.now() + 30_000,
    from,
    maxSlippageBps: 50,
    operationId: 'operation-id',
    signal: new AbortController().signal,
    to,
    ...overrides,
  }
}

function relayQuote(request: CrossChainRequest, overrides: Partial<PrivyQuoteResponse> = {}) {
  return quote({
    caip2: request.from.network,
    destination_caip2: request.to.network,
    output_token: request.to.asset,
    ...overrides,
  })
}

function relayAction(request: CrossChainRequest, overrides: Partial<PrivyAction> = {}) {
  return action({
    caip2: request.from.network,
    destination_caip2: request.to.network,
    output_token: request.to.asset,
    ...overrides,
  })
}

function savedQuote(request: CrossChainRequest): EstimatedCrossChainQuote {
  return {
    amountIn: 50n,
    amountOut: 100n,
    minAmountOut: 100n,
    expiresAt: request.deadlineAt,
    reference: request.operationId,
  }
}

function savedOperation(
  request: CrossChainRequest,
  reference?: string,
): CrossChainOperation<EstimatedCrossChainQuote> {
  const { signal: _signal, ...savedRequest } = request
  return {
    id: request.operationId,
    route: 'privy',
    requirementKey: 'key',
    request: savedRequest,
    quote: savedQuote(request),
    ...(reference === undefined ? {} : { reference }),
  }
}

/** A valid response whose listed fields may each be replaced by arbitrary JSON. */
function withArbitraryFields<value extends object>(base: value, fields: readonly string[]) {
  return fc
    .record(Object.fromEntries(fields.map((field) => [field, fc.jsonValue()])), {
      requiredKeys: [],
    })
    .map((replaced) => ({ ...base, ...replaced }))
}

const authorizationCases = [
  { name: 'without authorization', options: {}, authorization: {} },
  {
    name: 'with authorization',
    options: { authorizationContext: { signatures: ['signature'] } },
    authorization: { authorization_context: { signatures: ['signature'] } },
  },
]

describe('privy routes', () => {
  test.each([
    { name: 'privyEvmRoute', create: (client: PrivyClient) => swap(client) },
    {
      name: 'privyCrossChainRoute',
      create: (client: PrivyClient) => privyCrossChainRoute({ client, wallet }),
    },
  ])('$name is a frozen provider-managed route', ({ create }) => {
    const route = create(mockPrivy().client)
    expect(route).toMatchObject({ name: 'privy', executionMode: 'providerManaged' })
    expect(Object.isFrozen(route)).toBe(true)
  })

  test.each([
    { name: 'blank ID', wallet: { ...wallet, id: ' ' }, message: 'Privy wallet ID is required' },
    { name: 'empty ID', wallet: { ...wallet, id: '' }, message: 'Privy wallet ID is required' },
    {
      name: 'non-string ID',
      wallet: raw(wallet, { id: 5 }),
      message: 'Privy wallet ID is required',
    },
    {
      name: 'short address',
      wallet: raw(wallet, { address: '0x01' }),
      message: 'Privy wallet address must be an EVM address',
    },
    {
      name: 'uppercase address prefix',
      wallet: raw(wallet, { address: `0X${walletAddress.slice(2)}` }),
      message: 'Privy wallet address must be an EVM address',
    },
    { name: 'zero interval', pollIntervalMs: 0, message: 'pollIntervalMs must be positive' },
    { name: 'negative interval', pollIntervalMs: -1, message: 'pollIntervalMs must be positive' },
    {
      name: 'infinite interval',
      pollIntervalMs: Number.POSITIVE_INFINITY,
      message: 'pollIntervalMs must be positive',
    },
    {
      name: 'NaN interval',
      pollIntervalMs: Number.NaN,
      message: 'pollIntervalMs must be positive',
    },
  ])('rejects invalid options: $name', ({ wallet: invalidWallet, pollIntervalMs, message }) => {
    const options = {
      client: mockPrivy().client,
      wallet: invalidWallet ?? wallet,
      ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
    }
    expect(() => privyEvmRoute(options)).toThrow(invalidConfiguration(message))
    expect(() => privyCrossChainRoute(options)).toThrow(invalidConfiguration(message))
  })
})

describe('privyEvmRoute', () => {
  test('quotes and executes exact output with provider-managed slippage', async () => {
    const privy = mockPrivy()
    let funded = false
    privy.get.mockImplementation(async () => {
      funded = true
      return action()
    })
    const input = defineToken({
      addresses: { 8453: inputAddress },
      currency: 'USD',
      decimals: 6,
    })
    const output = defineToken({
      addresses: { 8453: outputAddress },
      currency: 'USD',
      decimals: 6,
    })
    const funder = evmFunder({
      outputs: [output],
      inputs: [input],
      routes: [swap(privy.client, { pollIntervalMs: 1 })],
      client: () => ({ account: { address: walletAddress } }) as unknown as EvmClient,
      balance: ({ token }) => (token.address === outputAddress ? (funded ? 100n : 0n) : 1_000n),
    })
    const requirement: PaymentRequirement = {
      protocol: 'x402',
      method: 'exact',
      intent: 'charge',
      network: 'eip155:8453',
      asset: outputAddress,
      amount: 100n,
    }

    await expect(
      funder.prepare(requirement, { operationId: 'fetch-attempt', signal, policy }),
    ).resolves.toMatchObject({
      funding: { input: { amount: 52n, quotedAmount: 50n }, reference: 'action-id' },
    })
    expect(privy.quote).toHaveBeenCalledWith(
      wallet.id,
      expect.objectContaining({
        amount_type: 'exact_output',
        base_amount: '100',
        slippage_bps: 50,
      }),
    )
    expect(privy.execute).toHaveBeenCalledWith(
      wallet.id,
      expect.objectContaining({
        amount_type: 'exact_output',
        idempotency_key: 'fetch-attempt',
        slippage_bps: 50,
      }),
    )
  })

  test.each(authorizationCases)(
    'sends exact same-chain swap parameters $name',
    async ({ options, authorization }) => {
      const privy = mockPrivy()
      const route = swap(privy.client, options)
      const parameters = {
        base_amount: '100',
        amount_type: 'exact_output',
        source: { asset_address: inputAddress, caip2: 'eip155:8453' },
        destination: { asset_address: outputAddress, caip2: 'eip155:8453' },
        slippage_bps: 100,
        ...authorization,
      }

      await route.quote(quoteRequest())
      await expect(route.execute(execRequest())).resolves.toStrictEqual({
        amountIn: 52n,
        reference: 'action-id',
      })
      expect(privy.quote).toHaveBeenCalledExactlyOnceWith(wallet.id, parameters)
      expect(privy.execute).toHaveBeenCalledExactlyOnceWith(wallet.id, {
        ...parameters,
        idempotency_key: operationId,
      })
      expect(privy.get).toHaveBeenCalledExactlyOnceWith('action-id', { wallet_id: wallet.id })
    },
  )

  test.each([
    { name: 'without expiry', response: quote(), expected: { amountIn: 50n } },
    {
      name: 'with expiry',
      response: quote({ expires_at: now + 1 }),
      expected: { amountIn: 50n, expiresAt: (now + 1) * 1_000 },
    },
    {
      name: 'explicit same-chain destination',
      response: quote({ destination_caip2: 'eip155:8453' }),
      expected: { amountIn: 50n },
    },
    {
      name: 'estimate above minimum',
      response: quote({ est_output_amount: '101' }),
      expected: { amountIn: 50n },
    },
    { name: 'minimum input', response: quote({ input_amount: '1' }), expected: { amountIn: 1n } },
  ])('accepts a Privy quote: $name', async ({ response, expected }) => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1_000)
    const privy = mockPrivy({ quote: response })
    const quoted = await swap(privy.client).quote(quoteRequest())
    expect(quoted).toStrictEqual(expected)
    expect(Object.isFrozen(quoted)).toBe(true)
  })

  test.each([
    { name: 'null', response: null, message: 'Invalid Privy quote' },
    { name: 'array', response: [], message: 'Invalid Privy quote' },
    { name: 'string', response: 'quote', message: 'Invalid Privy quote' },
    ...['bad', 'x50', '50x', ' 50', '0x32', '-1', '1.5', ''].map((input_amount) => ({
      name: `input amount ${JSON.stringify(input_amount)}`,
      response: quote({ input_amount }),
      message: 'Privy input amount is invalid',
    })),
    {
      name: 'numeric input amount',
      response: raw(quote(), { input_amount: 50 }),
      message: 'Privy input amount is invalid',
    },
    {
      name: 'zero input amount',
      response: quote({ input_amount: '0' }),
      message: 'Privy input amount must be positive',
    },
    {
      name: 'missing estimated output',
      response: raw(quote(), { est_output_amount: undefined }),
      message: 'Privy estimated output amount is invalid',
    },
    {
      name: 'zero estimated output',
      response: quote({ est_output_amount: '0' }),
      message: 'Privy estimated output amount must be positive',
    },
    {
      name: 'missing minimum output',
      response: raw(quote(), { minimum_output_amount: undefined }),
      message: 'Privy minimum output amount is invalid',
    },
    {
      name: 'zero minimum output',
      response: quote({ minimum_output_amount: '0' }),
      message: 'Privy minimum output amount must be positive',
    },
    {
      name: 'wrong source network',
      response: quote({ caip2: 'eip155:1' }),
      message: quoteMismatch,
    },
    {
      name: 'wrong destination',
      response: quote({ destination_caip2: 'eip155:1' }),
      message: quoteMismatch,
    },
    {
      name: 'wrong input',
      response: quote({ input_token: outputAddress }),
      message: quoteMismatch,
    },
    {
      name: 'missing input',
      response: raw(quote(), { input_token: undefined }),
      message: quoteMismatch,
    },
    {
      name: 'wrong output',
      response: quote({ output_token: inputAddress }),
      message: quoteMismatch,
    },
    {
      name: 'non-string output',
      response: raw(quote(), { output_token: 3 }),
      message: quoteMismatch,
    },
    {
      name: 'insufficient minimum',
      response: quote({ minimum_output_amount: '99' }),
      message: quoteMismatch,
    },
    {
      name: 'estimate below minimum',
      response: quote({ minimum_output_amount: '101' }),
      message: quoteMismatch,
    },
    { name: 'expired', response: quote({ expires_at: now - 1 }), message: invalidExpiry },
    { name: 'expiring now', response: quote({ expires_at: now }), message: invalidExpiry },
    {
      name: 'fractional expiry',
      response: quote({ expires_at: now + 1.5 }),
      message: invalidExpiry,
    },
    { name: 'unsafe expiry', response: quote({ expires_at: 2 ** 53 }), message: invalidExpiry },
    {
      name: 'string expiry',
      response: raw(quote(), { expires_at: String(now + 60) }),
      message: invalidExpiry,
    },
    { name: 'null expiry', response: raw(quote(), { expires_at: null }), message: invalidExpiry },
  ])('rejects an invalid Privy quote: $name', async ({ response, message }) => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1_000)
    const privy = mockPrivy()
    privy.quote.mockResolvedValueOnce(response as PrivyQuoteResponse)
    await expect(swap(privy.client).quote(quoteRequest())).rejects.toThrow(
      new FundingError(message),
    )
  })

  test('rejects arbitrary quote responses only with FundingError', async () => {
    const fields = [...Object.keys(quote()), 'destination_caip2', 'expires_at']
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.jsonValue(), withArbitraryFields(quote(), fields)),
        async (response) => {
          const privy = mockPrivy()
          privy.quote.mockResolvedValueOnce(response as PrivyQuoteResponse)
          await Promise.resolve(swap(privy.client).quote(quoteRequest())).then(
            (quoted) =>
              expect(quoted?.amountIn).toBe(BigInt((response as PrivyQuoteResponse).input_amount)),
            (error: unknown) => expect(error).toBeInstanceOf(FundingError),
          )
        },
      ),
      { numRuns: 200 },
    )
  })

  test.each(['quote', 'execute'] as const)(
    'rejects a mismatched wallet before Privy %s calls',
    async (method) => {
      const privy = mockPrivy()
      const route = swap(privy.client)
      await expect(
        method === 'quote'
          ? route.quote(quoteRequest({ account: otherAddress }))
          : route.execute(execRequest({ account: otherAddress })),
      ).rejects.toStrictEqual(new FundingError(walletMismatch))
      expect(privy.quote).not.toHaveBeenCalled()
      expect(privy.execute).not.toHaveBeenCalled()
    },
  )

  test.each([
    { name: 'empty', invalid: '' },
    { name: 'blank', invalid: ' ' },
    { name: 'undefined', invalid: undefined },
    { name: 'number', invalid: 5 },
  ])('rejects an invalid operation ID before execution: $name', async ({ invalid }) => {
    const privy = mockPrivy()
    await expect(
      swap(privy.client).execute(raw(execRequest(), { operationId: invalid })),
    ).rejects.toStrictEqual(
      invalidConfiguration('Privy idempotency key must be a non-empty string'),
    )
    expect(privy.execute).not.toHaveBeenCalled()
  })

  test('does not execute after cancellation', async () => {
    const privy = mockPrivy()
    const reason = new Error('stopped')
    await expect(
      swap(privy.client).execute(execRequest({ signal: AbortSignal.abort(reason) })),
    ).rejects.toBe(reason)
    expect(privy.execute).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'already passed', offset: -1 },
    { name: 'reached', offset: 0 },
  ])('does not execute when the deadline has $name', async ({ offset }) => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1_000)
    const privy = mockPrivy()
    await expect(
      swap(privy.client).execute(execRequest({ deadlineAt: now * 1_000 + offset })),
    ).rejects.toStrictEqual(new FundingError(deadlineExpired))
    expect(privy.execute).not.toHaveBeenCalled()
  })

  test('re-checks the deadline at execution after a quote that was live', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1_000)
    const privy = mockPrivy()
    const route = swap(privy.client)
    const request = execRequest({ deadlineAt: (now + 1) * 1_000 })
    await expect(route.quote(request)).resolves.toStrictEqual({ amountIn: 50n })
    vi.setSystemTime((now + 1) * 1_000)
    await expect(route.execute(request)).rejects.toStrictEqual(new FundingError(deadlineExpired))
    expect(privy.execute).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'failed', terminal: action({ status: 'failed' }), message: 'Privy swap was failed' },
    {
      name: 'rejected',
      terminal: action({ status: 'rejected' }),
      message: 'Privy swap was rejected',
    },
    {
      name: 'failed with a reason',
      terminal: raw(action({ status: 'failed' }), {
        failure_reason: { message: 'insufficient\nliquidity' },
      }),
      message: 'Privy swap was failed: "insufficient\\nliquidity"',
    },
    {
      name: 'failed with a long reason',
      terminal: raw(action({ status: 'rejected' }), {
        failure_reason: { message: 'x'.repeat(500) },
      }),
      message: `Privy swap was rejected: "${'x'.repeat(199)}…`,
    },
    {
      name: 'failed with a reason at the length bound',
      terminal: raw(action({ status: 'rejected' }), {
        failure_reason: { message: 'x'.repeat(198) },
      }),
      message: `Privy swap was rejected: "${'x'.repeat(198)}"`,
    },
    {
      name: 'failed with a malformed reason',
      terminal: raw(action({ status: 'failed' }), { failure_reason: { message: 1 } }),
      message: 'Privy swap was failed',
    },
    {
      name: 'failed with a non-object reason',
      terminal: raw(action({ status: 'failed' }), { failure_reason: 'busy' }),
      message: 'Privy swap was failed',
    },
    {
      name: 'unknown status',
      terminal: raw(action(), { status: 'cancelled' }),
      message: 'Privy action status "cancelled" is not recognized',
    },
    { name: 'non-object', terminal: null, message: invalidAction },
    { name: 'wrong action', terminal: action({ type: 'transfer' }), message: actionMismatch },
    { name: 'wrong network', terminal: action({ caip2: 'eip155:1' }), message: actionMismatch },
    {
      name: 'wrong destination',
      terminal: action({ destination_caip2: 'eip155:1' }),
      message: actionMismatch,
    },
    {
      name: 'wrong input token',
      terminal: action({ input_token: outputAddress }),
      message: actionMismatch,
    },
    {
      name: 'wrong output token',
      terminal: action({ output_token: inputAddress }),
      message: actionMismatch,
    },
    {
      name: 'missing output token',
      terminal: raw(action(), { output_token: undefined }),
      message: actionMismatch,
    },
    {
      name: 'wrong wallet',
      terminal: action({ wallet_id: 'other-wallet' }),
      message: identityMismatch,
    },
    {
      name: 'wrong action ID',
      terminal: action({ id: 'other-action' }),
      message: identityMismatch,
    },
    {
      name: 'short output',
      terminal: action({ output_amount: '99' }),
      message: 'Privy action delivered less than the requested exact output',
    },
    {
      name: 'invalid input',
      terminal: action({ input_amount: null }),
      message: 'Privy actual input amount is invalid',
    },
    {
      name: 'zero input',
      terminal: action({ input_amount: '0' }),
      message: 'Privy actual input amount must be positive',
    },
    {
      name: 'invalid output',
      terminal: action({ output_amount: null }),
      message: 'Privy actual output amount is invalid',
    },
    {
      name: 'zero output',
      terminal: action({ output_amount: '0' }),
      message: 'Privy actual output amount must be positive',
    },
  ])(
    'requires recovery of the action after an invalid terminal action: $name',
    async ({ terminal, message }) => {
      const privy = mockPrivy()
      privy.get.mockResolvedValueOnce(terminal as PrivyAction)
      await expect(swap(privy.client).execute(execRequest())).rejects.toStrictEqual(
        recovery(new FundingError(message), 'action-id'),
      )
    },
  )

  test.each([
    {
      name: 'explicit same-chain destination',
      terminal: action({ destination_caip2: 'eip155:8453' }),
    },
    { name: 'overdelivery', terminal: action({ output_amount: '101' }) },
  ])('accepts a terminal action: $name', async ({ terminal }) => {
    const privy = mockPrivy({ status: terminal })
    await expect(swap(privy.client).execute(execRequest())).resolves.toStrictEqual({
      amountIn: 52n,
      reference: 'action-id',
    })
  })

  test.each([
    { name: 'missing action ID', submitted: action({ id: ' ' }), message: identityMismatch },
    { name: 'empty action ID', submitted: action({ id: '' }), message: identityMismatch },
    {
      name: 'non-string action ID',
      submitted: raw(action(), { id: 5 }),
      message: identityMismatch,
    },
    {
      name: 'wrong wallet',
      submitted: action({ status: 'pending', wallet_id: 'other-wallet' }),
      message: identityMismatch,
    },
    { name: 'non-object', submitted: null, message: invalidAction },
  ])(
    'requires recovery without an action ID after an invalid submitted action: $name',
    async ({ submitted, message }) => {
      const privy = mockPrivy()
      privy.execute.mockResolvedValueOnce(submitted as PrivyAction)
      await expect(swap(privy.client).execute(execRequest())).rejects.toStrictEqual(
        recovery(new FundingError(message)),
      )
      expect(privy.get).not.toHaveBeenCalled()
    },
  )

  test('requires recovery without an action ID when Privy execute rejects', async () => {
    const cause = new Error('connection reset')
    const privy = mockPrivy()
    privy.execute.mockRejectedValueOnce(cause)
    await expect(swap(privy.client).execute(execRequest())).rejects.toStrictEqual(recovery(cause))
    expect(privy.get).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'configured', pollIntervalMs: 50, interval: 50 },
    { name: 'default', pollIntervalMs: undefined, interval: 1_000 },
  ])('polls pending actions at the $name interval', async ({ pollIntervalMs, interval }) => {
    vi.useFakeTimers()
    const privy = mockPrivy()
    privy.get.mockResolvedValueOnce(action({ status: 'pending' }))
    const route = swap(privy.client, pollIntervalMs === undefined ? {} : { pollIntervalMs })
    const execution = route.execute(execRequest())
    await vi.advanceTimersByTimeAsync(interval - 1)
    expect(privy.get).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(privy.get).toHaveBeenCalledTimes(2)
    await expect(execution).resolves.toStrictEqual({ amountIn: 52n, reference: 'action-id' })
  })

  test('stops polling at the confirmation deadline', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1_000)
    const privy = mockPrivy({ status: action({ status: 'pending' }) })
    const execution = swap(privy.client, { pollIntervalMs: 5_000 }).execute(
      execRequest({ deadlineAt: (now + 2) * 1_000 }),
    )
    const rejection = expect(execution).rejects.toStrictEqual(
      recovery(new FundingError('Privy swap confirmation timed out'), 'action-id'),
    )
    await vi.advanceTimersByTimeAsync(2_000)
    await rejection
    expect(privy.get).toHaveBeenCalledOnce()
  })

  test('requires recovery when cancelled between status calls', async () => {
    const privy = mockPrivy()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    privy.get.mockImplementationOnce(async () => {
      controller.abort(reason)
      return action({ status: 'pending' })
    })
    await expect(
      swap(privy.client).execute(execRequest({ signal: controller.signal })),
    ).rejects.toStrictEqual(recovery(reason, 'action-id'))
    expect(privy.get).toHaveBeenCalledOnce()
  })

  test('requires recovery when cancelled during submission', async () => {
    const controller = new AbortController()
    const reason = new Error('stopped')
    const privy = mockPrivy()
    privy.execute.mockImplementationOnce(async () => {
      controller.abort(reason)
      return action({ status: 'pending' })
    })
    await expect(
      swap(privy.client).execute(execRequest({ signal: controller.signal })),
    ).rejects.toStrictEqual(recovery(reason, 'action-id'))
    expect(privy.get).not.toHaveBeenCalled()
  })

  test('requires recovery when cancelled while waiting to poll Privy again', async () => {
    const controller = new AbortController()
    const reason = new Error('stopped')
    const privy = mockPrivy({ status: action({ status: 'pending' }) })
    const route = swap(privy.client, { pollIntervalMs: 5_000 })
    const execution = route.execute(execRequest({ signal: controller.signal }))
    await vi.waitFor(() => expect(privy.get).toHaveBeenCalledOnce())
    controller.abort(reason)
    await expect(execution).rejects.toStrictEqual(recovery(reason, 'action-id'))
  })
})

describe('privyCrossChainRoute', () => {
  test('quotes, submits, and reconciles one action under the operation ID', async () => {
    const request = relayRequest()
    const privy = mockPrivy({
      quote: relayQuote(request, { expires_at: Math.floor(Date.now() / 1_000) + 60 }),
      status: relayAction(request),
    })
    const route = privyCrossChainRoute({ client: privy.client, wallet })
    const quoted = await route.quote(request)
    const submitted = await route.submit({ request, quote: quoted })
    const { signal: _signal, ...saved } = request
    const operation = {
      id: request.operationId,
      route: route.name,
      requirementKey: 'key',
      request: saved,
      quote: quoted,
      reference: submitted.reference,
    }
    await expect(route.status(operation, { signal })).resolves.toStrictEqual({
      status: 'completed',
      amountIn: 52n,
      amountOut: 100n,
    })
    expect(submitted).toStrictEqual({ reference: 'action-id' })
    expect(privy.execute).toHaveBeenCalledExactlyOnceWith(
      wallet.id,
      expect.objectContaining({
        idempotency_key: 'operation-id',
        destination: expect.objectContaining({ destination_address: walletAddress }),
      }),
    )
    expect(privy.get).toHaveBeenCalledExactlyOnceWith('action-id', { wallet_id: wallet.id })
  })

  test.each(authorizationCases)(
    'quotes and submits exact cross-chain parameters $name',
    async ({ options, authorization }) => {
      const request = relayRequest({ to: baseUsdcAccount(otherAddress) })
      const privy = mockPrivy({ quote: relayQuote(request) })
      const route = privyCrossChainRoute({ client: privy.client, wallet, ...options })
      const parameters = {
        base_amount: '100',
        amount_type: 'exact_output',
        source: { asset_address: inputAddress, caip2: 'eip155:4217' },
        destination: {
          asset_address: request.to.asset,
          caip2: 'eip155:8453',
          destination_address: otherAddress,
        },
        slippage_bps: 50,
        ...authorization,
      }

      const quoted = await route.quote(request)
      await expect(route.submit({ request, quote: quoted })).resolves.toStrictEqual({
        reference: 'action-id',
      })
      expect(privy.quote).toHaveBeenCalledExactlyOnceWith(wallet.id, parameters)
      expect(privy.execute).toHaveBeenCalledExactlyOnceWith(wallet.id, {
        ...parameters,
        idempotency_key: 'operation-id',
      })
    },
  )

  test.each([
    { name: 'without provider expiry', offset: undefined, expiry: 0 },
    { name: 'with an earlier provider expiry', offset: -10, expiry: -10 },
    { name: 'with a later provider expiry', offset: 10, expiry: 0 },
  ])('bounds quote expiry by the request deadline $name', async ({ offset, expiry }) => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1_000)
    const request = relayRequest()
    const privy = mockPrivy({
      quote: relayQuote(request, {
        est_output_amount: '101',
        ...(offset === undefined ? {} : { expires_at: request.deadlineAt / 1_000 + offset }),
      }),
    })
    const quoted = await privyCrossChainRoute({ client: privy.client, wallet }).quote(request)
    expect(quoted).toStrictEqual({
      amountIn: 50n,
      amountOut: 101n,
      minAmountOut: 100n,
      expiresAt: request.deadlineAt + expiry * 1_000,
      reference: 'operation-id',
    })
    expect(Object.isFrozen(quoted)).toBe(true)
  })

  test.each(['quote', 'submit'] as const)(
    'rejects a mismatched wallet before Privy %s calls',
    async (method) => {
      const request = relayRequest({
        from: { ...tempoOusdAccount(otherAddress), asset: inputAddress },
      })
      const privy = mockPrivy({ quote: relayQuote(request) })
      const route = privyCrossChainRoute({ client: privy.client, wallet })
      await expect(
        method === 'quote'
          ? route.quote(request)
          : route.submit({ request, quote: savedQuote(request) }),
      ).rejects.toThrow(new FundingError(walletMismatch))
      expect(privy.quote).not.toHaveBeenCalled()
      expect(privy.execute).not.toHaveBeenCalled()
    },
  )

  test('does not submit at or after the request deadline', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(now * 1_000)
    const request = relayRequest({ deadlineAt: now * 1_000 })
    const privy = mockPrivy()
    await expect(
      privyCrossChainRoute({ client: privy.client, wallet }).submit({
        request,
        quote: savedQuote(request),
      }),
    ).rejects.toStrictEqual(new FundingError(deadlineExpired))
    expect(privy.execute).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'empty', id: '' },
    { name: 'blank', id: ' ' },
  ])('rejects an $name operation ID before submission', async ({ id }) => {
    const request = relayRequest({ operationId: id })
    const privy = mockPrivy()
    await expect(
      privyCrossChainRoute({ client: privy.client, wallet }).submit({
        request,
        quote: savedQuote(request),
      }),
    ).rejects.toStrictEqual(
      invalidConfiguration('Privy idempotency key must be a non-empty string'),
    )
    expect(privy.execute).not.toHaveBeenCalled()
  })

  test.each(['submit', 'status'] as const)(
    'checks cancellation before Privy %s calls',
    async (method) => {
      const controller = new AbortController()
      const reason = new Error('stopped')
      controller.abort(reason)
      const request = relayRequest({ signal: controller.signal })
      const privy = mockPrivy()
      const route = privyCrossChainRoute({ client: privy.client, wallet })
      await expect(
        method === 'submit'
          ? route.submit({ request, quote: savedQuote(request) })
          : route.status(savedOperation(request, 'action-id'), { signal: controller.signal }),
      ).rejects.toBe(reason)
      expect(privy.execute).not.toHaveBeenCalled()
      expect(privy.get).not.toHaveBeenCalled()
    },
  )

  test.each(['pending', 'succeeded', 'failed', 'rejected'])(
    'returns a %s submitted action for persistence and reconciliation',
    async (status) => {
      const request = relayRequest()
      const privy = mockPrivy({ execute: raw(relayAction(request), { status }) })
      const route = privyCrossChainRoute({ client: privy.client, wallet })
      await expect(route.submit({ request, quote: savedQuote(request) })).resolves.toStrictEqual({
        reference: 'action-id',
      })
    },
  )

  test.each([
    { name: 'wrong wallet', submitted: { wallet_id: 'other-wallet' }, message: identityMismatch },
    { name: 'blank action ID', submitted: { id: ' ' }, message: identityMismatch },
    { name: 'non-string action ID', submitted: { id: 5 }, message: identityMismatch },
    { name: 'non-object', submitted: null, message: invalidAction },
  ])('rejects $name submission', async ({ submitted, message }) => {
    const request = relayRequest()
    const privy = mockPrivy()
    privy.execute.mockResolvedValueOnce(
      (submitted === null ? null : raw(relayAction(request), submitted)) as PrivyAction,
    )
    const route = privyCrossChainRoute({ client: privy.client, wallet })
    await expect(route.submit({ request, quote: savedQuote(request) })).rejects.toStrictEqual(
      new FundingError(message),
    )
    expect(privy.execute).toHaveBeenCalledOnce()
  })

  test('requires the destination network in cross-chain quotes and actions', async () => {
    const request = relayRequest()
    const withoutDestination = quote({
      caip2: request.from.network,
      output_token: request.to.asset,
    })
    const invalidQuote = privyCrossChainRoute({
      client: mockPrivy({ quote: withoutDestination }).client,
      wallet,
    })
    await expect(invalidQuote.quote(request)).rejects.toThrow(new FundingError(quoteMismatch))

    const privy = mockPrivy({
      quote: { ...withoutDestination, destination_caip2: request.to.network },
      status: action({ caip2: request.from.network, output_token: request.to.asset }),
    })
    const route = privyCrossChainRoute({ client: privy.client, wallet })
    await expect(
      route.status(savedOperation(request, 'action-id'), { signal: request.signal }),
    ).rejects.toThrow(new FundingError(actionMismatch))
  })

  test('reports actual cross-chain spend for a completed action', async () => {
    const request = relayRequest()
    const privy = mockPrivy({ status: relayAction(request, { output_amount: '101' }) })
    const route = privyCrossChainRoute({ client: privy.client, wallet })
    await expect(
      route.status(savedOperation(request, 'action-id'), { signal: request.signal }),
    ).resolves.toStrictEqual({ status: 'completed', amountIn: 52n, amountOut: 101n })
    expect(privy.get).toHaveBeenCalledExactlyOnceWith('action-id', { wallet_id: wallet.id })
  })

  test.each([
    { status: 'pending', expected: 'pending' },
    { status: 'failed', expected: 'actionRequired' },
    { status: 'rejected', expected: 'actionRequired' },
  ])('maps $status actions to $expected', async ({ status, expected }) => {
    const request = relayRequest()
    const privy = mockPrivy({ status: raw(relayAction(request), { status }) })
    const route = privyCrossChainRoute({ client: privy.client, wallet })
    await expect(
      route.status(savedOperation(request, 'action-id'), { signal: request.signal }),
    ).resolves.toStrictEqual({ status: expected })
  })

  test.each([
    { name: 'an unknown', status: 'unknown', text: '"unknown"' },
    { name: 'a missing', status: undefined, text: 'undefined' },
    { name: 'a numeric', status: 1, text: '1' },
    { name: 'a long', status: 'y'.repeat(500), text: `"${'y'.repeat(199)}…` },
  ])('rejects $name action status', async ({ status, text }) => {
    const request = relayRequest()
    const privy = mockPrivy({ status: raw(relayAction(request), { status }) })
    const route = privyCrossChainRoute({ client: privy.client, wallet })
    await expect(
      route.status(savedOperation(request, 'action-id'), { signal: request.signal }),
    ).rejects.toStrictEqual(new FundingError(`Privy action status ${text} is not recognized`))
  })

  test.each([
    { name: 'non-object', status: null, message: invalidAction },
    { name: 'wrong action ID', status: { id: 'other-action' }, message: identityMismatch },
    { name: 'wrong wallet', status: { wallet_id: 'other-wallet' }, message: identityMismatch },
    { name: 'blank action ID', status: { id: ' ' }, message: identityMismatch },
    {
      name: 'pending action with a wrong ID',
      status: { id: 'other-action', status: 'pending' },
      message: identityMismatch,
    },
    { name: 'wrong network', status: { caip2: 'eip155:1' }, message: actionMismatch },
    {
      name: 'missing destination',
      status: { destination_caip2: undefined },
      message: actionMismatch,
    },
    {
      name: 'short output',
      status: { output_amount: '99' },
      message: 'Privy action delivered less than the requested exact output',
    },
  ])('rejects an invalid status action: $name', async ({ status, message }) => {
    const request = relayRequest()
    const privy = mockPrivy()
    privy.get.mockResolvedValueOnce(
      (status === null ? null : raw(relayAction(request), status)) as PrivyAction,
    )
    const route = privyCrossChainRoute({ client: privy.client, wallet })
    await expect(
      route.status(savedOperation(request, 'action-id'), { signal: request.signal }),
    ).rejects.toThrow(new FundingError(message))
  })

  test('requires a saved action ID', async () => {
    const request = relayRequest()
    const privy = mockPrivy()
    const route = privyCrossChainRoute({ client: privy.client, wallet })
    await expect(route.status(savedOperation(request), { signal: request.signal })).rejects.toThrow(
      new FundingError(
        'Privy action ID is unavailable for operation operation-id; reconcile it in Privy',
      ),
    )
    expect(privy.get).not.toHaveBeenCalled()
  })

  test('reports arbitrary status actions only as a status or FundingError', async () => {
    const request = relayRequest()
    const base = relayAction(request)
    const statuses = ['pending', 'completed', 'actionRequired']
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.jsonValue(), withArbitraryFields(base, Object.keys(base))),
        async (value) => {
          const privy = mockPrivy()
          privy.get.mockResolvedValueOnce(value as PrivyAction)
          const route = privyCrossChainRoute({ client: privy.client, wallet })
          await Promise.resolve(
            route.status(savedOperation(request, 'action-id'), { signal: request.signal }),
          ).then(
            (result) => expect(statuses).toContain(result.status),
            (error: unknown) => expect(error).toBeInstanceOf(FundingError),
          )
        },
      ),
      { numRuns: 200 },
    )
  })
})

describe('privyCrossChainRoute with crossChainFunder', () => {
  test('funds under the operation ID, persists the action ID, and reports actual spend', async () => {
    const request = relayRequest()
    const { from, to } = request
    let balance = 0n
    const privy = mockPrivy({
      quote: relayQuote(request, { expires_at: Math.floor(Date.now() / 1_000) + 60 }),
    })
    privy.get.mockImplementation(async () => {
      balance = 100n
      return relayAction(request)
    })
    const operations = memoryStore()
    const options = {
      from,
      to,
      routes: [privyCrossChainRoute({ client: privy.client, wallet })],
      balance: () => balance,
      pollIntervalMs: 1,
    }
    const requirement: PaymentRequirement = {
      protocol: 'x402',
      method: 'exact',
      intent: 'charge',
      network: to.network,
      asset: to.asset,
      amount: 100n,
    }

    await expect(
      crossChainFunder({ ...options, operations }).prepare(requirement, {
        operationId,
        policy,
        signal,
      }),
    ).resolves.toStrictEqual({
      funding: {
        status: 'acquired',
        route: 'privy',
        input: { network: from.network, asset: from.asset, quotedAmount: 50n, amount: 52n },
        output: { network: to.network, asset: to.asset, amount: 100n },
        reference: 'action-id',
      },
    })
    expect((await operations.get(operationId))?.reference).toBe('action-id')
    expect(privy.execute).toHaveBeenCalledExactlyOnceWith(
      wallet.id,
      expect.objectContaining({ idempotency_key: operationId }),
    )

    // Provider-managed routes cannot bound the debit, so a spending cap makes them ineligible.
    await expect(
      crossChainFunder({ ...options, balance: () => 0n, operations: memoryStore() }).prepare(
        requirement,
        {
          operationId: 'capped-attempt',
          signal,
          policy: {
            ...policy,
            maxFundingSpend: [{ network: from.network, asset: from.asset, amount: 1_000n }],
          },
        },
      ),
    ).rejects.toBeInstanceOf(NoRouteError)
    expect(privy.execute).toHaveBeenCalledOnce()
  })
})
