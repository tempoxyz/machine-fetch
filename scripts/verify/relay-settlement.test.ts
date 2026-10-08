import { encodeAbiParameters, encodeEventTopics, erc20Abi, type TransactionReceipt } from 'viem'
import { expect, test } from 'vitest'
import { authorizationEvents, verifySettlement } from './relay-settlement.js'

const input = {
  token: '0x0000000000000000000000000000000000000001',
  payer: '0x0000000000000000000000000000000000000002',
  merchant: '0x0000000000000000000000000000000000000003',
  nonce: `0x${'ab'.repeat(32)}`,
  amount: 10000n,
} as const
function fixture() {
  return {
    status: 'success' as TransactionReceipt['status'],
    logs: [
      {
        address: input.token,
        topics: encodeEventTopics({
          abi: authorizationEvents,
          eventName: 'AuthorizationUsed',
          args: { authorizer: input.payer, nonce: input.nonce },
        }),
        data: '0x',
      },
      {
        address: input.token,
        topics: encodeEventTopics({
          abi: erc20Abi,
          eventName: 'Transfer',
          args: { from: input.payer, to: input.merchant },
        }),
        data: encodeAbiParameters([{ type: 'uint256' }], [10000n]),
      },
    ] as unknown as TransactionReceipt['logs'],
  }
}
test('requires the exact transfer and authorization in the same successful receipt', () => {
  expect(() => verifySettlement(fixture(), input)).not.toThrow()
})
test.each(['revert', 'missing-authorization', 'wrong-token', 'wrong-amount', 'wrong-nonce'])(
  'rejects %s',
  (variant) => {
    const receipt = fixture()
    if (variant === 'revert') receipt.status = 'reverted'
    if (variant === 'missing-authorization') receipt.logs.shift()
    expect(() =>
      verifySettlement(receipt, {
        ...input,
        ...(variant === 'wrong-token' ? { token: input.payer } : {}),
        ...(variant === 'wrong-amount' ? { amount: 9999n } : {}),
        ...(variant === 'wrong-nonce' ? { nonce: `0x${'cd'.repeat(32)}` as const } : {}),
      }),
    ).toThrow()
  },
)
