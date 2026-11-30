import assert from 'node:assert/strict'
import { getOrderId } from '@relay-protocol/settlement-sdk'
import type { CrossChain, RelayProtocolRoute } from 'machine-fetch/cross-chain'

import {
  type Address,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  isAddress,
  parseAbi,
} from 'viem'
import { chains, isChainId } from './chains.js'

const depositAbi = parseAbi([
  'function depositErc20(address depositor,address token,uint256 amount,bytes32 id)',
])
const protocolChains = {
  tempo: 'ethereum-vm',
  base: 'ethereum-vm',
  ethereum: 'ethereum-vm',
} as const
const chainName = (chainId: number) => (isChainId(chainId) ? chains[chainId].name : undefined)

/** Verifies a Relay order and returns only locally reconstructed calls, never opaque provider calldata. */
export function relayCalls(
  quote: RelayProtocolRoute.ApiQuote,
  request: CrossChain.Request,
  depository: Address,
  depositAddress = false,
) {
  const amount = BigInt(quote.details?.currencyIn?.amount ?? '0')
  assert(amount > 0n)
  const calls: { to: Address; data: Hex; value: bigint }[] = []
  if (depositAddress) {
    assert.equal(quote.steps?.length, 1)
    const step = quote.steps[0]
    assert(step?.depositAddress && isAddress(step.depositAddress))
    assert.equal(step.items?.length, 1)
    const data = step.items[0]?.data
    assert(data)
    assert.equal(data.chainId, request.from.chainId)
    assert.equal(data.from?.toLowerCase(), request.from.owner.toLowerCase())
    assert.equal(data.to?.toLowerCase(), request.from.asset.toLowerCase())
    assert.equal(BigInt(data.value ?? '0'), 0n)
    const expected = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [step.depositAddress, amount],
    })
    assert.equal(data.data?.toLowerCase(), expected.toLowerCase())
    calls.push({ to: request.from.asset, data: expected, value: 0n })
    return calls
  }
  const protocol = (
    quote.protocol as
      | {
          v2?: {
            orderId: Hex
            orderData: Parameters<typeof getOrderId>[0]
            paymentDetails: { depository: string }
          }
        }
      | undefined
  )?.v2
  assert(protocol)
  const order = protocol.orderData
  assert.equal(order.inputs.length, 1)
  const input = order.inputs[0]
  assert(input)
  const { payment } = input
  assert.equal(payment.chainId, chainName(request.from.chainId))
  assert.equal(payment.currency.toLowerCase(), request.from.asset.toLowerCase())
  assert.equal(BigInt(payment.amount), amount)
  assert.equal(order.output.chainId, chainName(request.to.chainId))
  assert.equal(order.output.payments.length, 1)
  const output = order.output.payments[0]
  assert(output)
  assert.equal(output.recipient.toLowerCase(), request.to.owner.toLowerCase())
  assert.equal(output.currency.toLowerCase(), request.to.asset.toLowerCase())
  assert(BigInt(output.minimumAmount) >= request.amountOut)
  assert(order.output.deadline > Math.floor(Date.now() / 1000))
  assert.equal(order.output.calls.length, 0)
  assert.equal(order.fees.length, 0)
  // Same rules as the library's order check: every refund goes to the sender, one is on the
  // source chain, and each stays claimable until the output deadline.
  assert(
    input.refunds.some((refund) => refund.chainId === chainName(request.from.chainId)),
    'No source-chain refund',
  )
  for (const refund of input.refunds) {
    const asset =
      refund.chainId === chainName(request.from.chainId)
        ? request.from.asset
        : refund.chainId === chainName(request.to.chainId)
          ? request.to.asset
          : undefined
    assert(asset, 'Unexpected refund chain')
    assert.equal(refund.recipient.toLowerCase(), request.from.owner.toLowerCase())
    assert.equal(refund.currency.toLowerCase(), asset.toLowerCase())
    assert(/^\d+$/.test(refund.minimumAmount), 'Invalid refund minimum')
    // The order hash below rejects a deadline outside uint32.
    assert(refund.deadline >= order.output.deadline, 'Refund closes before the output deadline')
  }
  const orderId = getOrderId(order, protocolChains)
  assert.equal(orderId.toLowerCase(), protocol.orderId.toLowerCase())
  assert.equal(protocol.paymentDetails.depository.toLowerCase(), depository.toLowerCase())
  let deposits = 0
  for (const step of quote.steps ?? [])
    for (const item of step.items ?? []) {
      assert.equal(step.kind, 'transaction')
      const tx = item.data
      assert(tx)
      assert.equal(tx.chainId, request.from.chainId)
      assert.equal(tx.from?.toLowerCase(), request.from.owner.toLowerCase())
      assert.equal(BigInt(tx.value ?? '0'), 0n)
      assert(tx.data && tx.to)
      if (tx.to.toLowerCase() === request.from.asset.toLowerCase()) {
        const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data as Hex })
        assert(decoded.functionName === 'approve')
        assert.equal(decoded.args[0].toLowerCase(), depository.toLowerCase())
        assert.equal(decoded.args[1], amount)
        calls.push({
          to: request.from.asset,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'approve',
            args: [depository, amount],
          }),
          value: 0n,
        })
      } else {
        assert.equal(tx.to.toLowerCase(), depository.toLowerCase())
        const expected = encodeFunctionData({
          abi: depositAbi,
          functionName: 'depositErc20',
          args: [request.from.owner, request.from.asset, amount, orderId],
        })
        assert.equal(tx.data.toLowerCase(), expected.toLowerCase())
        calls.push({ to: depository, data: expected, value: 0n })
        deposits++
      }
    }
  assert.equal(deposits, 1)
  assert(calls.length <= 2)
  assert.equal(calls.at(-1)?.to.toLowerCase(), depository.toLowerCase())
  return calls
}
