import type { Address } from 'viem'
import { defineToken } from 'viem/tokens'
import { describe, expect, test, vi } from 'vitest'
import { fundingState } from '../../test/fixtures/cross-chain.js'
import { crossChainFund } from '../funders/cross-chain.js'

import { evmFund } from '../funders/evm.js'
import type {
  CrossChainOperation,
  CrossChainOperationStore,
  CrossChainRequest,
  EstimatedCrossChainQuote,
  EvmClient,
  EvmExecuteRequest,
  EvmQuoteRequest,
} from '../interfaces/evm.js'
import type { FundContext } from '../interfaces/funder.js'
import type { PaymentRequirement } from '../interfaces/payment.js'
import { baseUsdc, tempoOusd } from '../presets.js'
import {
  type PrivyAction,
  type PrivyClient,
  type PrivyQuoteResponse,
  type PrivySwapOptions,
  privyRoute,
  privySwap,
} from './privy.js'

const signal = new AbortController().signal

const walletAddress = '0x0000000000000000000000000000000000000001' as Address
const inputAddress = '0x0000000000000000000000000000000000000002' as Address
const outputAddress = '0x0000000000000000000000000000000000000003' as Address
const wallet = { id: 'wallet-id', address: walletAddress }
const policy: FundContext['policy'] = {
  sameCurrencyOnly: true,
  maxSlippageBps: 50,
  deadlineSeconds: 30,
}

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

function swap(client: PrivyClient, overrides: Partial<Omit<PrivySwapOptions, 'client'>> = {}) {
  return privySwap({ client, wallet, operationId: () => 'operation-id', ...overrides })
}

function quoteRequest(overrides: Partial<EvmQuoteRequest> = {}): EvmQuoteRequest {
  return {
    amountOut: 100n,
    chainId: 8453,
    client: {} as EvmClient,
    deadline: Math.floor(Date.now() / 1_000) + 30,
    maxSlippageBps: 100,
    signal: new AbortController().signal,
    tokenIn: { address: inputAddress, decimals: 6 },
    tokenOut: { address: outputAddress, decimals: 6 },
    ...overrides,
  }
}

function execRequest(overrides: Partial<EvmExecuteRequest> = {}): EvmExecuteRequest {
  const request = quoteRequest()
  const { deadline: _deadline, signal: _signal, ...quoted } = request
  return {
    ...quoted,
    account: walletAddress,
    quote: { amountIn: 50n },
    maxAmountIn: 51n,
    deadline: request.deadline,
    signal: request.signal,
    ...overrides,
  }
}

function relayRequest(overrides: Partial<CrossChainRequest> = {}): CrossChainRequest {
  const from = { ...tempoOusd(walletAddress), asset: inputAddress }
  const to = baseUsdc(walletAddress)
  return {
    amountOut: 100n,
    deadline: Math.floor(Date.now() / 1_000) + 30,
    from,
    maxSlippageBps: 50,
    id: 'operation-id',
    signal: new AbortController().signal,
    to,
    ...overrides,
  }
}

describe('privySwap', () => {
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
    const funder = evmFund({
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

    await expect(funder.prepare(requirement, { signal, policy })).resolves.toMatchObject({
      funding: { amountIn: 52n, quotedAmountIn: 50n, reference: 'action-id' },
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
        idempotency_key: 'operation-id',
        slippage_bps: 50,
      }),
    )
  })

  test.each([
    ['wrong output', quote({ output_token: inputAddress })],
    ['wrong destination', quote({ destination_caip2: 'eip155:1' })],
    ['insufficient minimum', quote({ minimum_output_amount: '99' })],
    ['expired', quote({ expires_at: 1 })],
  ])('rejects an invalid Privy quote: %s', async (_name, response) => {
    const privy = mockPrivy({ quote: response })
    const route = swap(privy.client)
    await expect(route.quote(quoteRequest({ maxSlippageBps: 50 }))).rejects.toThrow('Privy quote')
  })

  test('supports authorization, default slippage, quote expiry, and pending polling', async () => {
    const expiresAt = Math.floor(Date.now() / 1_000) + 20
    const privy = mockPrivy({ quote: quote({ expires_at: expiresAt }) })
    privy.get.mockResolvedValueOnce(action({ status: 'pending' })).mockResolvedValueOnce(action())
    const route = swap(privy.client, {
      authorizationContext: { signatures: ['signature'] },
      pollIntervalMs: 1,
    })
    await expect(route.quote(quoteRequest())).resolves.toMatchObject({ expiresAt })
    await expect(route.execute(execRequest())).resolves.toMatchObject({ amountIn: 52n })
    expect(privy.quote).toHaveBeenCalledWith(
      wallet.id,
      expect.objectContaining({
        authorization_context: { signatures: ['signature'] },
        slippage_bps: 100,
      }),
    )
    expect(privy.execute).toHaveBeenCalledWith(
      wallet.id,
      expect.objectContaining({ slippage_bps: 100 }),
    )
  })

  test.each([
    ['missing ID', { ...wallet, id: ' ' }, undefined],
    ['zero interval', wallet, 0],
    ['infinite interval', wallet, Number.POSITIVE_INFINITY],
  ])('rejects invalid options: %s', (_name, invalidWallet, pollIntervalMs) => {
    const privy = mockPrivy()
    expect(() =>
      privySwap({
        client: privy.client,
        wallet: invalidWallet,
        operationId: () => 'operation-id',
        ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
      }),
    ).toThrow()
  })

  test('rejects a mismatched wallet before execution', async () => {
    const privy = mockPrivy()
    const route = swap(privy.client)
    await expect(
      route.execute(execRequest({ account: '0x0000000000000000000000000000000000000004' })),
    ).rejects.toThrow('does not match')
    expect(privy.execute).not.toHaveBeenCalled()
  })

  test.each([[''], [undefined as unknown as string]])(
    'rejects an invalid operation ID: %s',
    async (operationId) => {
      const privy = mockPrivy()
      const route = swap(privy.client, { operationId: () => operationId })
      await expect(route.execute(execRequest())).rejects.toThrow(
        'operation ID must be a non-empty string',
      )
      expect(privy.execute).not.toHaveBeenCalled()
    },
  )

  test.each([
    ['failed', action({ status: 'failed' })],
    ['rejected', action({ status: 'rejected' })],
    ['wrong action', action({ type: 'transfer' })],
    ['wrong wallet', action({ wallet_id: 'other-wallet' })],
    ['wrong action ID', action({ id: 'other-action' })],
    ['wrong destination', action({ destination_caip2: 'eip155:1' })],
    ['short output', action({ output_amount: '99' })],
    ['invalid input', action({ input_amount: null })],
    ['zero input', action({ input_amount: '0' })],
  ])('rejects invalid terminal action: %s', async (_name, terminal) => {
    const privy = mockPrivy({ status: terminal })
    const route = swap(privy.client)
    await expect(route.execute(execRequest())).rejects.toThrow('Privy')
  })

  test('honors confirmation deadlines and cancellation between status calls', async () => {
    const privy = mockPrivy()
    const route = swap(privy.client)
    await expect(
      route.execute(execRequest({ deadline: Math.floor(Date.now() / 1_000) })),
    ).rejects.toThrow('timed out')

    const controller = new AbortController()
    privy.get.mockImplementationOnce(async () => {
      controller.abort(new Error('cancelled'))
      return action({ status: 'pending' })
    })
    await expect(route.execute(execRequest({ signal: controller.signal }))).rejects.toThrow(
      'cancelled',
    )
  })

  test('cancels while waiting to poll Privy again', async () => {
    const controller = new AbortController()
    const privy = mockPrivy({ status: action({ status: 'pending' }) })
    const route = swap(privy.client, { pollIntervalMs: 5_000 })
    const execution = route.execute(execRequest({ signal: controller.signal }))
    await vi.waitFor(() => expect(privy.get).toHaveBeenCalledOnce())
    controller.abort(new Error('stopped'))
    await expect(execution).rejects.toThrow('stopped')
  })

  test('rejects a non-object wallet action response', async () => {
    const privy = mockPrivy()
    privy.get.mockResolvedValueOnce(null as unknown as PrivyAction)
    await expect(swap(privy.client).execute(execRequest())).rejects.toThrow(
      'Invalid Privy wallet action',
    )
  })

  test.each([
    ['missing action ID', action({ id: ' ' })],
    ['wrong wallet', action({ status: 'pending', wallet_id: 'other-wallet' })],
  ])('rejects an invalid submitted action: %s', async (_name, submitted) => {
    const privy = mockPrivy({ execute: submitted })
    await expect(swap(privy.client).execute(execRequest())).rejects.toThrow(
      'configured wallet or action ID',
    )
    expect(privy.get).not.toHaveBeenCalled()
  })

  test.each([
    { ...quote(), input_amount: 'bad' },
    { ...quote(), input_amount: '0' },
  ])('rejects malformed quote response %#', async (response) => {
    const privy = mockPrivy({ quote: response as PrivyQuoteResponse })
    await expect(swap(privy.client).quote(quoteRequest())).rejects.toThrow('Privy')
  })

  test('rejects a non-object quote response', async () => {
    const privy = mockPrivy()
    privy.quote.mockResolvedValueOnce(null as unknown as PrivyQuoteResponse)
    await expect(swap(privy.client).quote(quoteRequest())).rejects.toThrow('Invalid Privy quote')
  })
})

describe('privyRoute', () => {
  test('persists the action ID and reports estimated and actual cross-chain spend', async () => {
    const from = { ...tempoOusd(walletAddress), asset: inputAddress }
    const to = baseUsdc(walletAddress)
    const privy = mockPrivy({
      quote: quote({
        caip2: from.network,
        destination_caip2: to.network,
        output_token: to.asset,
        expires_at: Math.floor(Date.now() / 1_000) + 60,
      }),
      status: action({
        caip2: from.network,
        destination_caip2: to.network,
        output_token: to.asset,
      }),
    })
    let balance = 0n
    privy.get.mockImplementation(async () => {
      balance = 100n
      return action({
        caip2: from.network,
        destination_caip2: to.network,
        output_token: to.asset,
      })
    })
    const entries = new Map<string, CrossChainOperation>()
    const operations: CrossChainOperationStore = {
      get: (id) => entries.get(id),
      claim: (operation) => {
        if (entries.has(operation.id)) return false
        entries.set(operation.id, structuredClone(operation))
        return true
      },
      setReference: (id, reference) => {
        entries.set(id, { ...(entries.get(id) as CrossChainOperation), reference })
      },
    }
    const route = privyRoute({ client: privy.client, wallet })
    const funder = crossChainFund({
      ...fundingState(),
      from,
      to,
      routes: [route],
      balance: () => balance,
      operationId: () => 'operation-id',
      operations,
      pollIntervalMs: 1,
    })
    const requirement: PaymentRequirement = {
      protocol: 'x402',
      method: 'exact',
      intent: 'charge',
      network: to.network,
      asset: to.asset,
      amount: 100n,
    }

    await expect(funder.prepare(requirement, { signal, policy })).resolves.toMatchObject({
      funding: { amountIn: 52n, quotedAmountIn: 50n, reference: 'action-id' },
    })
    expect(entries.get('operation-id')?.reference).toBe('action-id')
    expect(privy.execute).toHaveBeenCalledWith(
      wallet.id,
      expect.objectContaining({
        idempotency_key: 'operation-id',
        destination: expect.objectContaining({ destination_address: walletAddress }),
      }),
    )

    await expect(
      crossChainFund({
        ...fundingState(),
        from,
        to,
        routes: [route],
        balance: () => 0n,
        operationId: () => 'strict-operation',
        operations,
      }).prepare(requirement, {
        signal,
        policy: {
          ...policy,
          maxFundingSpend: [{ network: from.network, asset: from.asset, amount: 1_000n }],
        },
      }),
    ).rejects.toThrow('No trusted cross-chain route')

    await expect(funder.prepare(requirement, { signal, policy })).resolves.toMatchObject({
      funding: { quotedAmountIn: 50n },
    })
  })

  test.each(['failed', 'rejected'] as const)('rejects %s submission', async (status) => {
    const request = relayRequest()
    const privy = mockPrivy({
      execute: action({ status }),
      quote: quote({
        caip2: request.from.network,
        destination_caip2: request.to.network,
        output_token: request.to.asset,
      }),
    })
    const route = privyRoute({ client: privy.client, wallet })
    await expect(route.submit({ request, quote: await route.quote(request) })).rejects.toThrow(
      `Privy swap was ${status}`,
    )
  })

  test('requires the destination network in cross-chain quotes and actions', async () => {
    const request = relayRequest()
    const withoutDestination = quote({
      caip2: request.from.network,
      output_token: request.to.asset,
    })
    const invalidQuote = privyRoute({
      client: mockPrivy({ quote: withoutDestination }).client,
      wallet,
    })
    await expect(invalidQuote.quote(request)).rejects.toThrow('does not match')

    const privy = mockPrivy({
      quote: { ...withoutDestination, destination_caip2: request.to.network },
      status: action({ caip2: request.from.network, output_token: request.to.asset }),
    })
    const route = privyRoute({ client: privy.client, wallet })
    const relayQuote = await route.quote(request)
    const { signal: _signal, ...savedRequest } = request
    await expect(
      route.status(
        {
          id: request.id,
          route: route.name,
          requirementKey: 'key',
          request: savedRequest,
          quote: relayQuote,
          reference: 'action-id',
        },
        { signal: request.signal },
      ),
    ).rejects.toThrow('does not match')
  })

  test('maps pending and unsuccessful status and requires a saved action ID', async () => {
    const request = relayRequest()
    const privy = mockPrivy({
      quote: quote({
        caip2: request.from.network,
        destination_caip2: request.to.network,
        output_token: request.to.asset,
      }),
    })
    const route = privyRoute({ client: privy.client, wallet })
    const relayQuote = await route.quote(request)
    const { signal: _signal, ...savedRequest } = request
    const operation: CrossChainOperation<EstimatedCrossChainQuote> = {
      id: request.id,
      route: route.name,
      requirementKey: 'key',
      request: savedRequest,
      quote: relayQuote,
    }
    await expect(route.status(operation, { signal: request.signal })).rejects.toThrow(
      'action ID is unavailable',
    )
    privy.get.mockResolvedValueOnce(action({ status: 'pending' }))
    await expect(
      route.status({ ...operation, reference: 'action-id' }, { signal: request.signal }),
    ).resolves.toEqual({ status: 'pending' })
    privy.get.mockResolvedValueOnce(action({ status: 'failed' }))
    await expect(
      route.status({ ...operation, reference: 'action-id' }, { signal: request.signal }),
    ).resolves.toEqual({ status: 'actionRequired' })
  })
})
