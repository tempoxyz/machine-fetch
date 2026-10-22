import {
  type Abi,
  type Address,
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  numberToHex,
} from 'viem'

import type { EvmClient } from '../interfaces/evm.js'

/**
 * Calls a view function with a bare `eth_call` that names no sender. Viem's `readContract` sends
 * from the client's account, and an access key the chain has not published yet (a fresh login's,
 * until its first transaction registers it) fails such a call with `KeyNotFound`, though a read
 * needs no sender at all.
 */
export async function readWithoutSender(
  client: EvmClient,
  parameters: Readonly<{
    address: Address
    abi: Abi
    functionName: string
    args: readonly unknown[]
    blockNumber?: bigint | undefined
  }>,
): Promise<unknown> {
  const { address, abi, functionName, args, blockNumber } = parameters
  const data = encodeFunctionData({ abi, functionName, args } as never)
  const result = await client.request({
    method: 'eth_call',
    params: [
      { to: address, data },
      blockNumber === undefined ? 'latest' : numberToHex(blockNumber),
    ],
  } as never)
  return decodeFunctionResult({ abi, functionName, data: result as Hex } as never)
}
