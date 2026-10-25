import { x402Client } from '@x402/core/client'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { evm as evmMethod, Mppx, tempo as tempoMethod } from 'mppx/client'
import { createWalletClient, decodeFunctionData, getAddress, http, parseAbi } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { simulateContract, waitForTransactionReceipt, writeContract } from 'viem/actions'
import { base, tempo as tempoChain } from 'viem/chains'
import { defineToken, usdc, usdce, ousd as viemOusd } from 'viem/tokens'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { uniswap } from '../../../examples/swap-x402/uniswap.js'
import { LimitExceededError } from '../../../src/core/errors.js'
import { Evm } from '../../../src/entries/evm.js'
import { MppxFetch } from '../../../src/entries/mppx.js'
import { X402Fetch } from '../../../src/entries/x402.js'
import { MachineFetch } from '../../../src/index.js'
import type { EvmExecuteRequest } from '../../../src/interfaces/evm.js'
import { withServer } from './runtime.js'
import { tempoServer } from './tempo-server.js'
import { x402Server } from './x402-server.js'

vi.mock('viem/actions', async (original) => ({
  ...(await original<typeof import('viem/actions')>()),
  simulateContract: vi.fn(),
  writeContract: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
}))

const key = generatePrivateKey()
const account = privateKeyToAccount(key)
const ousd = '0x20c0000000000000000000000000000000000001'
const source = '0x0000000000000000000000000000000000000003' as const
const deployment = {
  chainId: base.id,
  tokenIn: source,
  tokenOut: usdc.addresses[base.id],
  router: source,
  quoter: source,
}
const depositAddress = '0x0000000000000000000000000000000000000002'
const hash = `0x${'ab'.repeat(32)}` as const
const baseWallet = createWalletClient({ account, chain: base, transport: http() })

beforeEach(() => {
  vi.stubEnv('RECIPIENT_ADDRESS', account.address)
  vi.stubEnv('SERVER_PRIVATE_KEY', key)
  vi.mocked(simulateContract).mockImplementation(
    async (_client, parameters) =>
      ({
        request: parameters,
        result: [100_000n, 0n, 0, 0n],
      }) as never,
  )
  vi.mocked(writeContract).mockResolvedValue(hash)
  vi.mocked(waitForTransactionReceipt).mockResolvedValue({ status: 'success' } as never)
})

/** Caps payments to an atomic amount of Base USDC. */
function baseUsdcLimit(amount: bigint) {
  return {
    maxPayment: [{ network: `eip155:${base.id}`, asset: usdc.addresses[base.id], amount }],
  } as const
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('runnable paid servers', () => {
  test('persists submitted hash even when receipt waiting fails', async () => {
    vi.mocked(waitForTransactionReceipt).mockRejectedValue(new Error('receipt unavailable'))
    const onSubmitted = vi.fn()
    const onSettlement = vi.fn()
    const payer = privateKeyToAccount(generatePrivateKey())
    const client = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(payer))
    const paid = MachineFetch.create({
      client: X402Fetch.client(client),
      maxPayment: { value: '0.25', currency: 'USD' },
      tokens: [Evm.token({ token: usdc, chainId: base.id })],
    })
    try {
      await withServer(x402Server({ onSubmitted, onSettlement }), async (origin) => {
        expect((await paid(`${origin}/api/paid`)).status).toBe(402)
      })
      expect(onSubmitted).toHaveBeenCalledWith(hash)
      expect(onSettlement).not.toHaveBeenCalled()
    } finally {
      paid.dispose()
    }
  })

  test.each([
    { name: 'USDC', status: 402 },
    { name: 'USD Coin', status: 200 },
  ])('Base Mppx authorization domain $name returns $status', async ({ name, status }) => {
    const payer = privateKeyToAccount(generatePrivateKey())
    const mppx = Mppx.create({
      methods: [evmMethod({ account: payer, currencies: [evmMethod.assets.base.USDC] })],
      polyfill: false,
    })
    const paid = MachineFetch.create({
      client: MppxFetch.client(mppx, { maxPaymentRetries: 1 }),
      ...baseUsdcLimit(10_000n),
    })
    try {
      await withServer(
        x402Server({ amount: '0.01', authorization: { name, version: '2' } }),
        async (origin) => {
          expect((await paid(`${origin}/api/paid`)).status).toBe(status)
        },
      )
      expect(writeContract).toHaveBeenCalledTimes(status === 200 ? 1 : 0)
    } finally {
      paid.dispose()
    }
  })

  test.each([
    { path: '/api/paid', allowed: true },
    { path: '/api/expensive', allowed: false },
  ])('Tempo policy gates $path before credential creation', async ({ path, allowed }) => {
    const beforeSigning = new Error('Stopped before live signing')
    const createCredential = vi.fn().mockRejectedValue(beforeSigning)
    const mppx = Mppx.create({
      methods: [{ ...tempoMethod.charge({ account }), createCredential }],
      polyfill: false,
    })
    const fetchPaid = MachineFetch.create({
      client: MppxFetch.client(mppx, {
        autoSwap: {
          tokens: [
            defineToken({ addresses: { [tempoChain.id]: ousd }, currency: 'USD', decimals: 6 }),
          ],
        },
      }),
      maxPayment: { value: '0.25', currency: 'USD' },
      maxSlippageBps: 50,
    })
    try {
      await withServer(tempoServer(), async (origin) => {
        await expect(fetchPaid(`${origin}${path}`)).rejects.toThrow(
          allowed ? beforeSigning : LimitExceededError,
        )
      })
      if (allowed)
        expect(createCredential).toHaveBeenCalledWith(
          expect.objectContaining({
            context: expect.objectContaining({
              // The configured token first, then the trusted defaults other than the requested
              // pathUSD; Mppx swaps only from these (`fallback: false`).
              autoSwap: {
                tokenIn: [
                  getAddress(ousd),
                  getAddress(usdce.addresses[tempoChain.id]),
                  getAddress(viemOusd.addresses[tempoChain.id]),
                ],
                slippage: 0.5,
                fallback: false,
              },
            }),
          }),
        )
      else expect(createCredential).not.toHaveBeenCalled()
      expect(writeContract).not.toHaveBeenCalled()
    } finally {
      fetchPaid.dispose()
    }
  })

  test('official x402 client pays the local server with a real signature and mocked settlement', async () => {
    const payer = privateKeyToAccount(generatePrivateKey())
    const client = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(payer))
    const fetchPaid = MachineFetch.create({
      client: X402Fetch.client(client),
      maxPayment: { value: '0.25', currency: 'USD' },
      tokens: [Evm.token({ token: usdc, chainId: base.id })],
    })
    try {
      await withServer(x402Server(), async (origin) => {
        const response = await fetchPaid(`${origin}/api/paid`)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ data: 'Paid with USDC via x402' })
      })
      expect(simulateContract).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          functionName: 'transferWithAuthorization',
          args: expect.arrayContaining([payer.address, account.address, 100_000n]),
        }),
      )
      expect(writeContract).toHaveBeenCalledOnce()
    } finally {
      fetchPaid.dispose()
    }
  })

  test('settlement errors are redacted before upstream logging or responses', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(simulateContract).mockRejectedValue(new Error('secret transaction details'))
    const payer = privateKeyToAccount(generatePrivateKey())
    const client = new x402Client().register(`eip155:${base.id}`, new ExactEvmScheme(payer))
    const fetchPaid = MachineFetch.create({
      client: X402Fetch.client(client),
      maxPayment: { value: '0.25', currency: 'USD' },
      tokens: [Evm.token({ token: usdc, chainId: base.id })],
    })
    try {
      await withServer(x402Server(), async (origin) => {
        const response = await fetchPaid(`${origin}/api/paid`)
        expect(response.status).toBe(402)
        expect(await response.text()).not.toContain('secret transaction details')
      })
      expect(log).not.toHaveBeenCalled()
      expect(writeContract).not.toHaveBeenCalled()
    } finally {
      fetchPaid.dispose()
    }
  })

  test('server errors never disclose upstream error messages', async () => {
    await withServer(
      async () => {
        throw new Error('secret upstream payload')
      },
      async (origin) => {
        const response = await fetch(origin)
        expect(response.status).toBe(500)
        expect(await response.text()).toBe('Payment verification or settlement failed')
      },
    )
  })
})

function swapInput(): EvmExecuteRequest {
  return {
    client: baseWallet,
    chainId: base.id,
    account: account.address,
    operationId: 'swap-attempt',
    tokenIn: { address: source, decimals: 6, currency: 'USD' },
    tokenOut: { address: usdc.addresses[base.id], decimals: 6, currency: 'USD' },
    amountOut: 100_000n,
    maxSlippageBps: 50,
    maxAmountIn: 100_500n,
    quote: { amountIn: 100_000n },
    deadlineAt: Date.now() + 120_000,
    signal: new AbortController().signal,
  }
}

describe('Uniswap example executor', () => {
  test.each([100, 500, 3000] as const)('quotes the configured %i fee tier', async (fee) => {
    const input = { ...swapInput(), signal: new AbortController().signal }
    expect(await uniswap(fee, deployment).quote(input)).toEqual({
      amountIn: 100_000n,
      expiresAt: input.deadlineAt,
    })
    expect(simulateContract).toHaveBeenCalledWith(
      baseWallet,
      expect.objectContaining({
        functionName: 'quoteExactOutputSingle',
        args: [expect.objectContaining({ fee, amount: 100_000n })],
      }),
    )
  })

  test('bounds approval, preserves the signer, and encodes recipient, output, input cap, and deadline', async () => {
    const input = swapInput()
    expect(await uniswap(100, deployment).execute(input)).toEqual({ reference: hash })
    const writes = vi.mocked(writeContract).mock.calls
    expect(writes).toHaveLength(2)
    expect(writes[0]?.[1]).toMatchObject({
      account,
      functionName: 'approve',
      args: [expect.any(String), 100_500n],
    })
    const transaction = writes[1]?.[1] as unknown as { args: [bigint, [`0x${string}`]] }
    expect(transaction.args[0]).toBe(BigInt(Math.floor(input.deadlineAt / 1_000)))
    const call = decodeFunctionData({
      abi: parseAbi([
        'function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)',
      ]),
      data: transaction.args[1][0],
    })
    expect(call.args[0]).toMatchObject({
      recipient: account.address,
      amountOut: 100_000n,
      amountInMaximum: 100_500n,
    })
  })

  test.each(['chain', 'input', 'output', 'wallet', 'expired', 'aborted'] as const)(
    'rejects %s before writing',
    async (invalid) => {
      const input = swapInput()
      const modified: EvmExecuteRequest = {
        ...input,
        ...(invalid === 'chain' ? { chainId: 1 } : {}),
        ...(invalid === 'input' ? { tokenIn: input.tokenOut } : {}),
        ...(invalid === 'output' ? { tokenOut: input.tokenIn } : {}),
        ...(invalid === 'wallet' ? { account: depositAddress } : {}),
        ...(invalid === 'expired' ? { deadlineAt: 0 } : {}),
        ...(invalid === 'aborted' ? { signal: AbortSignal.abort() } : {}),
      }
      await expect(uniswap(100, deployment).execute(modified)).rejects.toThrow()
      expect(writeContract).not.toHaveBeenCalled()
    },
  )

  test('failed approval prevents swap submission', async () => {
    vi.mocked(waitForTransactionReceipt).mockResolvedValue({ status: 'reverted' } as never)
    await expect(uniswap(100, deployment).execute(swapInput())).rejects.toThrow('reverted')
    expect(writeContract).toHaveBeenCalledOnce()
  })

  test('cancellation after approval prevents swap submission', async () => {
    const controller = new AbortController()
    vi.mocked(waitForTransactionReceipt).mockImplementation(async () => {
      controller.abort()
      return { status: 'success' } as never
    })
    await expect(
      uniswap(100, deployment).execute({ ...swapInput(), signal: controller.signal }),
    ).rejects.toThrow()
    expect(writeContract).toHaveBeenCalledOnce()
  })
})
