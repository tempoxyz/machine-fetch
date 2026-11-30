import type { CrossChain } from 'machine-fetch/cross-chain'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { relay } from './inventory-relay.js'

const mocks = vi.hoisted(() => ({
  routes: [] as CrossChain.Route[],
  readContract: vi.fn(),
  transferSync: vi.fn(),
  verify: vi.fn(),
  settle: vi.fn(),
}))

vi.mock('viem', async (importOriginal) => ({
  ...(await importOriginal<typeof import('viem')>()),
  createPublicClient: () => ({ getCode: async () => '0x', readContract: mocks.readContract }),
}))
vi.mock('viem/tempo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem/tempo')>()
  return {
    ...actual,
    Actions: {
      ...actual.Actions,
      token: { ...actual.Actions.token, transferSync: mocks.transferSync },
    },
  }
})
vi.mock('@x402/core/server', () => ({
  HTTPFacilitatorClient: class {
    verify = mocks.verify
    settle = mocks.settle
  },
}))
vi.mock('mppx/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('mppx/client')>()),
  Mppx: { create: () => ({ createCredential: async () => 'credential' }) },
}))
vi.mock('mppx/x402', async (importOriginal) => {
  const actual = await importOriginal<typeof import('mppx/x402')>()
  return {
    ...actual,
    Header: { ...actual.Header, decodePaymentSignature: () => ({ payload: {} }) },
  }
})
vi.mock('machine-fetch/cross-chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('machine-fetch/cross-chain')>()),
  CrossChainFunder: {
    create: (options: { routes: CrossChain.Route[] }) => {
      mocks.routes.push(...options.routes)
      return {}
    },
  },
}))

beforeEach(() => {
  mocks.routes.length = 0
  vi.clearAllMocks()
  mocks.readContract.mockResolvedValue(1_000_000n)
  mocks.verify.mockResolvedValue({ isValid: true })
  mocks.settle.mockResolvedValue({ success: true, transaction: '0xsettled' })
  mocks.transferSync.mockResolvedValue({ receipt: { transactionHash: '0xsource' } })
})

describe('inventory relay submit', () => {
  test.each([
    { name: 'live request', abort: false, transfers: 1 },
    { name: 'cancelled during the balance read', abort: true, transfers: 0 },
  ])('$name', async ({ abort, transfers }) => {
    relay({
      operations: {} as never,
      payerPrivateKey: `0x${'01'.repeat(32)}`,
      relayPrivateKey: `0x${'02'.repeat(32)}`,
    })
    const route = mocks.routes[0]
    if (!route) throw new Error('relay did not create its route')
    const controller = new AbortController()
    const request = {
      operationId: 'op',
      amountOut: 10n,
      deadlineAt: Date.now() + 60_000,
      signal: controller.signal,
    } as CrossChain.Request
    const quote = await route.quote(request)
    let finishRead: (balance: bigint) => void = () => {}
    mocks.readContract.mockReturnValueOnce(
      new Promise<bigint>((resolve) => {
        finishRead = resolve
      }),
    )
    const submitted = route.submit({ quote, request } as never)
    await vi.waitFor(() => expect(mocks.readContract).toHaveBeenCalledTimes(2))
    if (abort) controller.abort()
    finishRead(0n)
    if (abort) await expect(submitted).rejects.toThrow('aborted')
    else await expect(submitted).resolves.toMatchObject({ reference: '0xsettled' })
    expect(mocks.transferSync).toHaveBeenCalledTimes(transfers)
    expect(mocks.settle).toHaveBeenCalledTimes(transfers)
  })
})
