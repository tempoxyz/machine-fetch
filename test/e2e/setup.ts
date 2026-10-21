import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  type Abi,
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  type Hex,
  http,
  parseAbi,
  zeroAddress,
} from 'viem'
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts'
import { foundry, tempo } from 'viem/chains'
import { Actions, Addresses } from 'viem/tempo'
import { startNodes } from './nodes.js'

const require = createRequire(import.meta.url)
const mintAbi = parseAbi(['function mint(address to,uint256 value)'])
const maker = mnemonicToAccount('test test test test test test test test test test test junk')
export const artifacts = () => {
  const solc = require('solc') as { compile(input: string): string }
  const output = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: 'Solidity',
        sources: {
          'Fixtures.sol': {
            content: readFileSync(new URL('./contracts/Fixtures.sol', import.meta.url), 'utf8'),
          },
        },
        settings: {
          optimizer: { enabled: true, runs: 200 },
          evmVersion: 'cancun',
          outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
        },
      }),
    ),
  ) as {
    contracts: Record<string, Record<string, { abi: Abi; evm: { bytecode: { object: string } } }>>
    errors?: { severity: string; formattedMessage: string }[]
  }
  if (output.errors?.some((error) => error.severity === 'error'))
    throw new Error('Local Solidity fixtures failed to compile')
  const contracts = output.contracts['Fixtures.sol']
  if (
    !contracts?.LocalToken ||
    !contracts.LocalLiquidity ||
    !contracts.LocalFeeWrapper ||
    !contracts.LocalStargate
  )
    throw new Error('Missing local Solidity artifacts')
  return {
    token: contracts.LocalToken,
    liquidity: contracts.LocalLiquidity,
    feeWrapper: contracts.LocalFeeWrapper,
    stargate: contracts.LocalStargate,
  }
}

/** Provisions real Tempo and EVM chains, tokens, liquidity, and disposable payer accounts. */
export async function localnet() {
  const nodes = await startNodes()
  try {
    const tempoChain = defineChain({
      ...tempo,
      id: 31337,
      name: 'Local Tempo',
      rpcUrls: { default: { http: [nodes.tempoUrl] } },
    })
    const evmChain = defineChain({
      ...foundry,
      id: 31338,
      name: 'Local EVM',
      rpcUrls: { default: { http: [nodes.evmUrl] } },
    })
    const payer = privateKeyToAccount(generatePrivateKey())
    const recipient = privateKeyToAccount(generatePrivateKey())
    console.log(
      JSON.stringify({
        case: 'disposable-wallet-registry',
        networks: [tempoChain.id, evmChain.id],
        wallets: [
          { role: 'payer', address: payer.address },
          { role: 'recipient', address: recipient.address },
          { role: 'fixture-maker', address: maker.address },
        ],
        keyRetention: 'Local-only test keys; never fund these addresses on mainnet.',
      }),
    )
    const tempoMaker = createWalletClient({
      account: maker,
      chain: tempoChain,
      pollingInterval: 50,
      transport: http(nodes.tempoUrl),
    })
    const tempoPayer = createWalletClient({
      account: payer,
      chain: tempoChain,
      pollingInterval: 50,
      transport: http(nodes.tempoUrl),
    })
    const evmMaker = createWalletClient({
      account: maker,
      chain: evmChain,
      pollingInterval: 50,
      transport: http(nodes.evmUrl),
    })
    const evmPayer = createWalletClient({
      account: payer,
      chain: evmChain,
      pollingInterval: 50,
      transport: http(nodes.evmUrl),
    })
    const evmPublic = createPublicClient({
      chain: evmChain,
      pollingInterval: 50,
      transport: http(nodes.evmUrl),
    })
    const confirmed = async (hash: Hex) => {
      const receipt = await evmPublic.waitForTransactionReceipt({ hash })
      if (receipt.status !== 'success') throw new Error('Local setup transaction reverted')
      return receipt
    }
    for (const to of [payer.address, recipient.address])
      await confirmed(await evmMaker.sendTransaction({ to, value: 10n ** 18n }))

    const { token: tempoUsdc } = await Actions.token.createSync(tempoMaker, {
      name: 'USDC',
      symbol: 'USDC',
      currency: 'USD',
      quoteToken: Addresses.pathUsd,
    })
    await Actions.token.grantRolesSync(tempoMaker, {
      token: tempoUsdc,
      to: maker.address,
      roles: ['issuer'],
    })
    await Actions.token.mintSync(tempoMaker, {
      token: tempoUsdc,
      to: maker.address,
      amount: 100_000_000n,
    })
    await Actions.token.approveSync(tempoMaker, {
      token: tempoUsdc,
      spender: Addresses.stablecoinDex,
      amount: 100_000_000n,
    })
    await Actions.dex.createPairSync(tempoMaker, { base: tempoUsdc })
    await Actions.dex.placeSync(tempoMaker, {
      token: tempoUsdc,
      amount: 100_000_000n,
      type: 'sell',
      tick: 0,
    })
    await Actions.token.transferSync(tempoMaker, {
      token: Addresses.pathUsd,
      to: payer.address,
      amount: 10_000_000n,
    })

    const compiled = artifacts()
    const deploy = async (artifact: { abi: Abi; bytecode: Hex }, args: readonly unknown[] = []) => {
      const receipt = await confirmed(await evmMaker.deployContract({ ...artifact, args }))
      if (!receipt.contractAddress) throw new Error('Local deployment has no address')
      return receipt.contractAddress
    }
    const tokenArtifact = {
      abi: compiled.token.abi,
      bytecode: `0x${compiled.token.evm.bytecode.object}` as Hex,
    }
    const source = await deploy(tokenArtifact, ['USDT', 'USDT'])
    const usdc = await deploy(tokenArtifact, ['USDC', 'USDC'])
    const factory = await deploy(
      require('@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json'),
    )
    const router = await deploy(
      require('@uniswap/swap-router-contracts/artifacts/contracts/SwapRouter02.sol/SwapRouter02.json'),
      [zeroAddress, factory, zeroAddress, zeroAddress],
    )
    const quoter = await deploy(
      require('@uniswap/v3-periphery/artifacts/contracts/lens/QuoterV2.sol/QuoterV2.json'),
      [factory, zeroAddress],
    )
    const factoryAbi = parseAbi([
      'function createPool(address tokenA,address tokenB,uint24 fee) returns (address pool)',
      'function getPool(address tokenA,address tokenB,uint24 fee) view returns (address pool)',
    ])
    await confirmed(
      await evmMaker.writeContract({
        address: factory,
        abi: factoryAbi,
        functionName: 'createPool',
        args: [source, usdc, 500],
      }),
    )
    const pool = await evmPublic.readContract({
      address: factory,
      abi: factoryAbi,
      functionName: 'getPool',
      args: [source, usdc, 500],
    })
    await confirmed(
      await evmMaker.writeContract({
        address: pool,
        abi: parseAbi(['function initialize(uint160 sqrtPriceX96)']),
        functionName: 'initialize',
        args: [2n ** 96n],
      }),
    )
    const liquidity = await deploy(
      {
        abi: compiled.liquidity.abi,
        bytecode: `0x${compiled.liquidity.evm.bytecode.object}` as Hex,
      },
      [pool],
    )
    for (const address of [source, usdc])
      await confirmed(
        await evmMaker.writeContract({
          address,
          abi: mintAbi,
          functionName: 'mint',
          args: [liquidity, 10n ** 12n],
        }),
      )
    await confirmed(
      await evmMaker.writeContract({
        address: liquidity,
        abi: parseAbi(['function seed()']),
        functionName: 'seed',
      }),
    )
    await confirmed(
      await evmMaker.writeContract({
        address: source,
        abi: mintAbi,
        functionName: 'mint',
        args: [payer.address, 10_000_000n],
      }),
    )
    await confirmed(
      await evmMaker.writeContract({
        address: usdc,
        abi: mintAbi,
        functionName: 'mint',
        args: [maker.address, 100_000_000n],
      }),
    )
    return {
      payer,
      recipient,
      maker,
      tempoChain,
      evmChain,
      tempoMaker,
      tempoPayer,
      evmMaker,
      evmPayer,
      evmPublic,
      tempoUsdc,
      source,
      usdc,
      pool,
      router,
      quoter,
      tempoUrl: nodes.tempoUrl,
      evmUrl: nodes.evmUrl,
      artifacts: compiled,
      balance: (asset: Address, owner: Address) =>
        evmPublic.readContract({
          address: asset,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [owner],
        }),
      close: nodes.close,
    }
  } catch (error) {
    await nodes.close()
    throw error
  }
}

/** Fully isolated local example environment. */
export type Localnet = Awaited<ReturnType<typeof localnet>>

/** Runs one example against fresh local chains and cleans up even after a failed assertion. */
export async function runLocal(run: (local: Localnet) => Promise<void>) {
  const local = await localnet()
  try {
    await run(local)
  } finally {
    await local.close()
  }
}
