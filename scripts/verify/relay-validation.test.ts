import assert from 'node:assert/strict'
import { getOrderId, type Order } from '@relay-protocol/settlement-sdk'
import type { CrossChainRequest } from 'machine-fetch/interfaces/evm'

import { encodeFunctionData, erc20Abi, parseAbi } from 'viem'
import { describe, expect, test } from 'vitest'
import { relayCalls } from './relay-validation.js'

const payer = '0x0000000000000000000000000000000000000001'
const token = '0x0000000000000000000000000000000000000002'
const output = '0x0000000000000000000000000000000000000003'
const depository = '0x0000000000000000000000000000000000000004'
const address = '0x0000000000000000000000000000000000000005'
const request: CrossChainRequest = {
  operationId: 'test',
  amountOut: 100n,
  deadline: 2_000_000_000,
  maxSlippageBps: 50,
  signal: new AbortController().signal,
  from: {
    owner: payer,
    asset: token,
    chainId: 4217,
    network: 'eip155:4217',
    currency: 'USD',
    decimals: 6,
  },
  to: {
    owner: payer,
    asset: output,
    chainId: 8453,
    network: 'eip155:8453',
    currency: 'USD',
    decimals: 6,
  },
}
/** Quote details matching `request`; validation reads only the source amount. */
const details = {
  currencyIn: { amount: '105', currency: { address: token, chainId: 4217 } },
  currencyOut: { amount: '100', currency: { address: output, chainId: 8453 } },
  recipient: payer,
  sender: payer,
}
function item<T>(values: readonly T[], index = 0): T {
  const value = values[index]
  assert(value !== undefined)
  return value
}
function fixture() {
  const order: Order = {
    version: 'v1',
    solverChainId: 'base',
    solver: address,
    salt: `0x${'01'.repeat(32)}`,
    inputs: [
      {
        payment: { chainId: 'tempo', currency: token, amount: '105', weight: '1' },
        refunds: [
          {
            chainId: 'tempo',
            recipient: payer,
            currency: token,
            minimumAmount: '0',
            deadline: 2_000_000_000,
            extraData: '0x',
          },
        ],
      },
    ],
    output: {
      chainId: 'base',
      payments: [
        { recipient: payer, currency: output, minimumAmount: '100', expectedAmount: '100' },
      ],
      calls: [],
      deadline: 2_000_000_000,
      extraData: '0x',
    },
    fees: [],
  }
  const orderId = getOrderId(order, { tempo: 'ethereum-vm', base: 'ethereum-vm' })
  const tx = {
    chainId: 4217,
    from: payer,
    to: depository,
    value: '0',
    data: encodeFunctionData({
      abi: parseAbi([
        'function depositErc20(address depositor,address token,uint256 amount,bytes32 id)',
      ]),
      functionName: 'depositErc20',
      args: [payer, token, 105n, orderId],
    }),
  }
  return {
    details,
    protocol: { v2: { orderId, orderData: order, paymentDetails: { depository } } },
    steps: [
      {
        kind: 'transaction',
        items: [
          {
            data: {
              ...tx,
              to: token,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'approve',
                args: [depository, 105n],
              }),
            },
          },
          { data: tx },
        ],
      },
    ],
  }
}
describe('live Relay executor validation', () => {
  test('reconstructs only the bounded approval and order-bound deposit', () => {
    const quote = fixture()
    const calls = relayCalls(quote, request, depository)
    expect(calls.map(({ data }) => data)).toEqual(
      quote.steps[0]?.items.map(({ data }) => data.data),
    )
  })
  test.each(['valid', 'recipient', 'currency', 'chain'] as const)(
    'destination refund validates its endpoint: %s',
    (variant) => {
      const quote = fixture()
      const order = quote.protocol.v2.orderData
      item(order.output.payments).recipient = address
      item(order.inputs).refunds.push({
        chainId: variant === 'chain' ? 'ethereum' : 'base',
        recipient: variant === 'recipient' ? payer : address,
        currency: variant === 'currency' ? token : output,
        minimumAmount: '0',
        deadline: 2_000_000_000,
        extraData: '0x',
      })
      const orderId = getOrderId(order, {
        tempo: 'ethereum-vm',
        base: 'ethereum-vm',
        ethereum: 'ethereum-vm',
      })
      quote.protocol.v2.orderId = orderId
      item(item(quote.steps).items, 1).data.data = encodeFunctionData({
        abi: parseAbi([
          'function depositErc20(address depositor,address token,uint256 amount,bytes32 id)',
        ]),
        functionName: 'depositErc20',
        args: [payer, token, 105n, orderId],
      })
      const destinationRequest: CrossChainRequest = {
        ...request,
        to: { ...request.to, owner: address },
      }
      if (variant === 'valid')
        expect(relayCalls(quote, destinationRequest, depository)).toHaveLength(2)
      else expect(() => relayCalls(quote, destinationRequest, depository)).toThrow()
    },
  )
  test.each([
    [
      'recipient',
      (quote: ReturnType<typeof fixture>) => {
        item(quote.protocol.v2.orderData.output.payments).recipient = address
      },
    ],
    [
      'minimum output',
      (quote: ReturnType<typeof fixture>) => {
        item(quote.protocol.v2.orderData.output.payments).minimumAmount = '99'
      },
    ],
    [
      'source currency',
      (quote: ReturnType<typeof fixture>) => {
        item(quote.protocol.v2.orderData.inputs).payment.currency = output
      },
    ],
    [
      'destination chain',
      (quote: ReturnType<typeof fixture>) => {
        quote.protocol.v2.orderData.output.chainId = 'ethereum'
      },
    ],
    [
      'refund recipient',
      (quote: ReturnType<typeof fixture>) => {
        item(item(quote.protocol.v2.orderData.inputs).refunds).recipient = address
      },
    ],
    [
      'expired order',
      (quote: ReturnType<typeof fixture>) => {
        quote.protocol.v2.orderData.output.deadline = 1
      },
    ],
    [
      'order hash',
      (quote: ReturnType<typeof fixture>) => {
        quote.protocol.v2.orderId = `0x${'00'.repeat(32)}`
      },
    ],
    [
      'depository',
      (quote: ReturnType<typeof fixture>) => {
        quote.protocol.v2.paymentDetails.depository = address
      },
    ],
    [
      'excess approval',
      (quote: ReturnType<typeof fixture>) => {
        item(item(quote.steps).items).data.data = encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [depository, 106n],
        })
      },
    ],
    [
      'native value',
      (quote: ReturnType<typeof fixture>) => {
        item(item(quote.steps).items, 1).data.value = '1'
      },
    ],
    [
      'foreign signer',
      (quote: ReturnType<typeof fixture>) => {
        item(item(quote.steps).items, 1).data.from = address
      },
    ],
  ] as const)('rejects tampered %s before any signing', (_name, mutate) => {
    const quote = fixture()
    mutate(quote)
    expect(() => relayCalls(quote, request, depository)).toThrow()
  })
  test.each([false, true])(
    'strict address transfer validates token and amount (tampered=%s)',
    (tampered) => {
      const data = encodeFunctionData({
        abi: erc20Abi,
        functionName: 'transfer',
        args: [address, tampered ? 106n : 105n],
      })
      const quote = {
        details,
        steps: [
          {
            depositAddress: address,
            items: [{ data: { from: payer, to: token, value: '0', chainId: 4217, data } }],
          },
        ],
      }
      if (tampered) expect(() => relayCalls(quote, request, depository, true)).toThrow()
      else
        expect(relayCalls(quote, request, depository, true)).toEqual([
          { to: token, data, value: 0n },
        ])
    },
  )
})
