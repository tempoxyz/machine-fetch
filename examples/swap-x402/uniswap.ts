import { evmRoute } from 'machine-fetch/funders/evm'
import type { EvmExecuteRequest, EvmQuoteRequest } from 'machine-fetch/interfaces/evm'
import { type Address, encodeFunctionData, erc20Abi, getAddress, parseAbi } from 'viem'
import { simulateContract, waitForTransactionReceipt, writeContract } from 'viem/actions'

const quoterAbi = parseAbi([
  'function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
])
const routerAbi = parseAbi([
  'function exactOutputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountOut,uint256 amountInMaximum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountIn)',
  'function multicall(uint256 deadline,bytes[] data) payable returns (bytes[] results)',
])

/** Locally configured deployment and token pair; never populated from an API challenge. */
export type UniswapDeployment = {
  chainId: number
  router: Address
  quoter: Address
  tokenIn: Address
  tokenOut: Address
}

/** Quotes one trusted Uniswap V3 pool, then approves and swaps only the required shortfall. */
export function uniswap(fee: 100 | 500 | 3000, deployment: UniswapDeployment) {
  const { router, quoter } = deployment
  const matches = (input: Pick<EvmQuoteRequest, 'chainId' | 'client' | 'tokenIn' | 'tokenOut'>) =>
    input.chainId === deployment.chainId &&
    input.client.chain?.id === deployment.chainId &&
    getAddress(input.tokenIn.address) === getAddress(deployment.tokenIn) &&
    getAddress(input.tokenOut.address) === getAddress(deployment.tokenOut)

  return evmRoute({
    name: `uniswap-v3-${fee}`,
    async quote(input) {
      input.signal.throwIfAborted()
      if (!matches(input)) return undefined
      const { result } = await simulateContract(input.client, {
        address: quoter,
        abi: quoterAbi,
        functionName: 'quoteExactOutputSingle',
        args: [
          {
            tokenIn: input.tokenIn.address,
            tokenOut: input.tokenOut.address,
            amount: input.amountOut,
            fee,
            sqrtPriceLimitX96: 0n,
          },
        ],
      })
      return { amountIn: result[0], expiresAt: input.deadline }
    },
    async execute(input) {
      if (!matches(input)) throw new Error('Unsupported Uniswap route')
      const account = input.client.account
      if (!account || account.address.toLowerCase() !== input.account.toLowerCase())
        throw new Error('Swap wallet mismatch')
      const swap = encodeFunctionData({
        abi: routerAbi,
        functionName: 'exactOutputSingle',
        args: [
          {
            tokenIn: input.tokenIn.address,
            tokenOut: input.tokenOut.address,
            fee,
            recipient: input.account,
            amountOut: input.amountOut,
            amountInMaximum: input.maxAmountIn,
            sqrtPriceLimitX96: 0n,
          },
        ],
      })
      checkDeadline(input)
      const approval = await simulateContract(input.client, {
        account,
        address: input.tokenIn.address,
        abi: erc20Abi,
        functionName: 'approve',
        args: [router, input.maxAmountIn],
      })
      checkDeadline(input)
      const approvalHash = await writeContract(input.client, approval.request)
      await confirmed(input, approvalHash)
      checkDeadline(input)
      // Router02's multicall enforces the deadline on-chain as well as the input maximum.
      const transaction = await simulateContract(input.client, {
        account,
        address: router,
        abi: routerAbi,
        functionName: 'multicall',
        args: [BigInt(input.deadline), [swap]],
      })
      checkDeadline(input)
      const hash = await writeContract(input.client, transaction.request)
      await confirmed(input, hash)
      return { reference: hash }
    },
  })
}

function checkDeadline(input: EvmExecuteRequest) {
  input.signal?.throwIfAborted()
  if (Math.floor(Date.now() / 1_000) >= input.deadline) throw new Error('Swap deadline expired')
}

async function confirmed(input: EvmExecuteRequest, hash: `0x${string}`) {
  const receipt = await waitForTransactionReceipt(input.client, { hash })
  if (receipt.status !== 'success') throw new Error('Swap transaction reverted')
}
