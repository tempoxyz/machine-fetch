import { type Address, createClient, custom, encodeAbiParameters, zeroAddress } from 'viem'
import { base } from 'viem/chains'
import { describe, expect, test, vi } from 'vitest'
import { relayAccount, relayRequest, tempoChain } from '../../test/fixtures/relay.js'
import { FundingError, FundingLimitError, SourceBalanceError } from '../core/errors.js'
import { estimateSourceGas, isTempo } from './evm-tx.js'
import { assertSpendLimit } from './shared.js'

const request = relayRequest()
const feeToken = tempoChain.feeToken as Address

/** A client whose gas estimation fails with `failure`, and that reads fixed balances. */
function failing(
  chain: typeof base | typeof tempoChain,
  failure: unknown,
  balances: Readonly<{ native?: bigint; token?: bigint; failReads?: boolean }> = {},
) {
  const reads: unknown[] = []
  const client = createClient({
    account: relayAccount,
    chain,
    transport: custom(
      {
        async request({ method, params }: { method: string; params: unknown }) {
          if (method === 'eth_estimateGas') throw failure
          if (balances.failReads) throw new Error('read failed')
          reads.push([method, params])
          if (method === 'eth_getBalance') return `0x${(balances.native ?? 0n).toString(16)}`
          if (method === 'eth_call')
            return encodeAbiParameters([{ type: 'uint256' }], [balances.token ?? 0n])
          throw new Error(`Unsupported ${method}`)
        },
      },
      { retryCount: 0 },
    ),
  })
  return { client, reads }
}

const call = { account: relayAccount.address, to: request.from.asset, data: '0x' as const }

describe('estimateSourceGas', () => {
  test('returns the estimate', async () => {
    const client = createClient({
      chain: base,
      transport: custom({ request: async () => '0x5208' }),
    })
    await expect(estimateSourceGas(client, call, request, 1n)).resolves.toBe(21_000n)
  })

  test.each<{ name: string; message: string; held: bigint; required: bigint }>([
    {
      name: 'a token shortfall',
      message: 'execution reverted: ERC20: transfer amount exceeds balance',
      held: 7n,
      required: 36_014n,
    },
    {
      name: 'a TIP-20 shortfall',
      message: 'execution reverted: InsufficientBalance',
      held: 7n,
      required: 36_014n,
    },
  ])('reports $name as a source balance refusal', async ({ message, held, required }) => {
    const failure = new Error(message)
    const { client } = failing(tempoChain, failure, { token: held })
    const refusal = await estimateSourceGas(client, call, request, 36_014n).catch((e) => e)
    expect(refusal).toBeInstanceOf(SourceBalanceError)
    expect(refusal).toMatchObject({
      network: request.from.network,
      asset: request.from.asset,
      held,
      required,
    })
    expect((refusal as Error).cause).toBeInstanceOf(Error)
    expect((refusal as Error).message).toContain(
      `The funding account holds ${held} atomic units of ${request.from.asset}, less than the 36014 the transactions spend`,
    )
  })

  test.each<{ name: string; message: string; required: bigint }>([
    {
      name: 'with the amount the node wanted',
      message: 'insufficient funds for gas * price + value: address 0x1 have 3 want 900',
      required: 900n,
    },
    { name: 'without one', message: 'InsufficientFundsError', required: 4n },
  ])('reports a native gas shortfall $name', async ({ message, required }) => {
    const { client, reads } = failing(base, new Error(message), { native: 3n })
    const refusal = await estimateSourceGas(client, call, request, 1n).catch((e) => e)
    expect(reads).toEqual([['eth_getBalance', [request.from.owner, 'latest']]])
    expect(refusal).toStrictEqual(
      new SourceBalanceError(
        { network: request.from.network, asset: zeroAddress, required, held: 3n },
        { message: `The funding account cannot pay gas in ${zeroAddress}; it holds 3` },
      ),
    )
  })

  test("reads a Tempo gas shortfall in the chain's fee token", async () => {
    const outer = new Error('estimation failed', { cause: new Error('insufficient funds') })
    const { client, reads } = failing(tempoChain, outer, { token: 2n })
    const refusal = await estimateSourceGas(client, call, request, 1n).catch((e) => e)
    expect(refusal).toMatchObject({ asset: feeToken, held: 2n, required: 3n })
    expect(JSON.stringify(reads).toLowerCase()).toContain(feeToken.slice(2).toLowerCase())
  })

  test.each([
    ['an unrelated failure', new Error('execution reverted'), {}],
    ['a non-error failure', 'insufficient funds', {}],
    [
      'a shortfall whose balance cannot be read',
      new Error('insufficient funds'),
      { failReads: true },
    ],
  ])('rethrows %s', async (_name, failure, balances) => {
    const { client } = failing(base, failure, balances)
    const rejection = await estimateSourceGas(client, call, request, 1n).catch((e) => e)
    expect(rejection).not.toBeInstanceOf(SourceBalanceError)
    expect(rejection).toMatchObject({ name: 'EstimateGasExecutionError' })
  })

  /** Names and messages of an error and its causes, as the shortfall patterns read them. */
  const chainText = (error: unknown): string => {
    const parts: string[] = []
    for (let current = error; current instanceof Error; current = current.cause)
      parts.push(current.name, current.message)
    return parts.join('\n')
  }
  /** A failure whose shortfall is reported `depth` causes below a padded one. */
  const nested = (depth: number, padding = 0): Error => {
    let failure = new Error('insufficient funds')
    for (let level = 1; level < depth; level++) failure = new Error('cause', { cause: failure })
    return new Error('estimation failed', {
      cause: new Error('x'.repeat(padding), { cause: failure }),
    })
  }

  // Viem wraps the transport's failure twice, so with the padding cause it sits three causes deep.
  test.each([
    ['within the matched causes', 4, true],
    ['below the matched causes', 5, false],
  ])('matches a shortfall %s', async (_name, depth, refused) => {
    const { client } = failing(base, nested(depth), { native: 3n })
    const rejection = await estimateSourceGas(client, call, request, 1n).catch((e) => e)
    expect(rejection instanceof SourceBalanceError).toBe(refused)
  })

  test.each([
    ['ending at the bound', 0, true],
    ['ending past the bound', 1, false],
  ])('matches a shortfall %s of the matched text', async (_name, extra, refused) => {
    const keyword = 'insufficient funds'
    const probe = failing(base, nested(1), { native: 3n })
    const viemError = (await estimateSourceGas(probe.client, call, request, 1n).catch((e) => e))
      .cause
    const end = chainText(viemError).indexOf(keyword) + keyword.length
    const { client } = failing(base, nested(1, 16_384 - end + extra), { native: 3n })
    const rejection = await estimateSourceGas(client, call, request, 1n).catch((e) => e)
    expect(rejection instanceof SourceBalanceError).toBe(refused)
  })

  test('reads the wanted amount only where it starts a line of the matched text', async () => {
    const failure = new Error('insufficient funds', { cause: new Error('want 900') })
    const { client } = failing(base, failure, { native: 3n })
    await expect(estimateSourceGas(client, call, request, 1n)).rejects.toMatchObject({
      required: 900n,
    })
  })
})

describe('isTempo', () => {
  test.each([
    ['a Tempo chain', tempoChain, true],
    ['a chain without serializers', base, false],
  ])('detects %s', (_name, chain, expected) => {
    expect(isTempo(createClient({ chain, transport: custom({ request: async () => 0 }) }))).toBe(
      expected,
    )
  })
})

describe('assertSpendLimit', () => {
  const token = request.from.asset
  test.each([
    ['an unrestricted signer', undefined],
    ['a limit that covers the spend', 10n],
  ])('accepts %s', async (_name, limit) => {
    const read = vi.fn(() => limit)
    await expect(assertSpendLimit(read, request, token, 10n, 'Route')).resolves.toBeUndefined()
    expect(read).toHaveBeenCalledWith({
      network: request.from.network,
      token,
      owner: request.from.owner,
    })
  })

  test('refuses a limit below the spend', async () => {
    await expect(
      assertSpendLimit(async () => 9n, request, token, 10n, 'Route'),
    ).rejects.toStrictEqual(
      new FundingLimitError(
        {
          network: request.from.network,
          asset: token,
          required: 10n,
          limit: 9n,
          setting: 'spendLimit',
        },
        { message: `Route needs 10 atomic units of the spending limit for ${token}; 9 remains` },
      ),
    )
  })

  test.each([-1n, 1, null])('rejects a malformed limit %s', async (limit) => {
    await expect(
      assertSpendLimit(() => limit as never, request, token, 10n, 'Route'),
    ).rejects.toStrictEqual(
      new FundingError('Route spendLimit must return a non-negative bigint or undefined'),
    )
  })
})
