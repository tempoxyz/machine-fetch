import assert from 'node:assert/strict'
import { Policy } from 'machine-fetch'
import { type Address, createWalletClient, http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Actions, Addresses, Account as TempoAccount } from 'viem/tempo'
import { run as crossChain } from '../../examples/cross-chain-swap/client.js'
import { run as swap } from '../../examples/swap-and-pay/client.js'
import { run as keySwap } from '../../examples/swap-with-key-limit/client.js'
import { run as x402 } from '../../examples/swap-x402/client.js'
import { fundingState } from '../fixtures/cross-chain.js'
import { inventoryRelay } from './relay.js'
import { failed, printResponse, withServer } from './servers/runtime.js'
import { tempoServer } from './servers/tempo-server.js'
import { x402Server } from './servers/x402-server.js'
import { runLocal } from './setup.js'
import { verifyAtomicSwap } from './verify.js'

await runLocal(async (local) => {
  const tempoBalance = (token: Address = Addresses.pathUsd, account = local.payer.address) =>
    Actions.token.getBalance(local.tempoPayer, { token, account }).then(({ amount }) => amount)
  const scenarios = {
    async 'swap-and-pay'() {
      await payTempo(swap)
    },
    async 'swap-with-limits'() {
      await payTempo(swap, true)
    },
    async 'swap-with-key-limit'() {
      // A fresh wallet, so DEX state left by earlier scenarios cannot change what the key spends.
      const root = privateKeyToAccount(generatePrivateKey())
      const rootClient = createWalletClient({
        account: root,
        chain: { ...local.tempoChain, feeToken: Addresses.pathUsd },
        pollingInterval: 50,
        transport: http(local.tempoUrl),
      })
      await Actions.token.transferSync(local.tempoPayer, {
        token: Addresses.pathUsd,
        to: root.address,
        amount: 2_000_000n,
        feeToken: Addresses.pathUsd,
      })
      const key = TempoAccount.fromSecp256k1(generatePrivateKey(), { access: root })
      // $0.01 at 50 bps is at most 10_050 per spend; the approve and the DEX's pull make 20_100.
      const budget = 20_100n
      // Covers one spend and the transaction fee the key also pays in pathUSD, not both spends.
      const once = 10_050n + 8_000n
      await Actions.accessKey.authorizeSync(rootClient, {
        accessKey: key,
        expiry: Math.floor(Date.now() / 1000) + 3_600,
        // A limited key may spend only the tokens it lists, so it also lists the USDC it pays.
        limits: [
          { token: Addresses.pathUsd, limit: once },
          { token: local.tempoUsdc, limit: 1_000_000n },
        ],
        feeToken: Addresses.pathUsd,
      })
      const wallet = createWalletClient({
        account: key,
        chain: local.tempoChain,
        pollingInterval: 50,
        transport: http(local.tempoUrl),
      })
      const remaining = () =>
        Actions.accessKey
          .getRemainingLimit(rootClient, {
            account: root.address,
            accessKey: key,
            token: Addresses.pathUsd,
          })
          .then((limit) => limit.remaining)
      await withServer(
        tempoServer({
          chain: local.tempoChain,
          rpcUrl: local.tempoUrl,
          recipient: local.recipient.address,
          currency: local.tempoUsdc,
        }),
        async (origin) => {
          const url = `${origin}/api/paid`
          const rootBalance = (token: Address = Addresses.pathUsd) =>
            tempoBalance(token, root.address)
          const pathUsd = await rootBalance()
          const unchanged = async () => {
            assert.equal(await rootBalance(), pathUsd)
            assert.equal(await rootBalance(local.tempoUsdc), 0n)
            assert.equal(await remaining(), once)
          }
          // Without the limit, the swap passes a single-spend check and reverts in simulation.
          await assert.rejects(
            swap(wallet as never, local.tempoUsdc, url),
            /reverted/,
            'an unbudgeted swap through the key must revert',
          )
          await unchanged()
          // With it, the swap is never offered: payment uses the balance, which holds no USDC.
          await assert.rejects(
            keySwap(wallet, local.tempoUsdc, url),
            'a budgeted payment must not swap',
          )
          await unchanged()
          console.log('Verified a key limit covering one swap spend is never asked to swap.')

          // Fees the key pays in pathUSD count against the same limit, so leave headroom.
          const limit = budget + 1_000_000n
          await Actions.accessKey.updateLimitSync(rootClient, {
            accessKey: key,
            token: Addresses.pathUsd,
            limit,
            feeToken: Addresses.pathUsd,
          })
          const received = await tempoBalance(local.tempoUsdc, local.recipient.address)
          const response = await keySwap(wallet, local.tempoUsdc, url)
          await verifyAtomicSwap(local, response, root.address)
          await printResponse(response)
          assert.equal(
            await tempoBalance(local.tempoUsdc, local.recipient.address),
            received + 10_000n,
          )
          // The DEX pulled 10_000; the approve was charged against the limit on top of every
          // pathUSD debit (that pull and the fee).
          const debited = pathUsd - (await rootBalance())
          const used = limit - (await remaining())
          assert(used >= 2n * 10_000n)
          assert(used - debited > 9_000n)
        },
      )
    },
    async 'swap-x402'() {
      const before = await local.balance(local.source, local.payer.address)
      await payEvm((url) =>
        x402(
          local.evmPayer,
          {
            chainId: local.evmChain.id,
            router: local.router,
            quoter: local.quoter,
            tokenIn: local.source,
            tokenOut: local.usdc,
          },
          url,
        ),
      )
      const spent = before - (await local.balance(local.source, local.payer.address))
      assert(spent >= 100_000n && spent <= 101_000n)
    },
    async 'cross-chain-swap'() {
      const before = await tempoBalance()
      const inventory = await local.balance(local.usdc, local.maker.address)
      await payEvm((url) =>
        crossChain(
          local.payer,
          {
            from: {
              chainId: local.tempoChain.id,
              network: `eip155:${local.tempoChain.id}`,
              asset: Addresses.pathUsd,
              owner: local.payer.address,
              currency: 'USD',
              decimals: 6,
            },
            to: {
              chainId: local.evmChain.id,
              network: `eip155:${local.evmChain.id}`,
              asset: local.usdc,
              owner: local.payer.address,
              currency: 'USD',
              decimals: 6,
            },
            ...fundingState(),
            routes: [inventoryRelay(local)],
            balance: ({ asset, owner }) => local.balance(asset, owner),
          },
          url,
        ),
      )
      assert(before - (await tempoBalance()) >= 100_000n)
      assert.equal(await local.balance(local.usdc, local.maker.address), inventory - 100_000n)
    },
  }
  async function payTempo(run: typeof swap, reject = false) {
    assert.equal(await tempoBalance(local.tempoUsdc), 0n)
    const before = await tempoBalance()
    const received = await tempoBalance(local.tempoUsdc, local.recipient.address)
    await withServer(
      tempoServer({
        chain: local.tempoChain,
        rpcUrl: local.tempoUrl,
        recipient: local.recipient.address,
        currency: local.tempoUsdc,
      }),
      async (origin) => {
        const response = await run(local.tempoPayer, local.tempoUsdc, `${origin}/api/paid`)
        await verifyAtomicSwap(local, response)
        await printResponse(response)
        assert(before - (await tempoBalance()) >= 10_000n)
        assert.equal(
          await tempoBalance(local.tempoUsdc, local.recipient.address),
          received + 10_000n,
        )
        assert.equal(await tempoBalance(local.tempoUsdc), 0n)
        if (reject) {
          const balances = [
            await tempoBalance(),
            await tempoBalance(local.tempoUsdc, local.recipient.address),
          ]
          await assert.rejects(
            run(local.tempoPayer, local.tempoUsdc, `${origin}/api/expensive`),
            Policy.LimitExceededError,
          )
          assert.deepEqual(
            [await tempoBalance(), await tempoBalance(local.tempoUsdc, local.recipient.address)],
            balances,
          )
          console.log('Verified policy rejection without a payment.')
        }
      },
    )
  }
  async function payEvm(run: (url: string) => Promise<Response>) {
    assert.equal(await local.balance(local.usdc, local.payer.address), 0n)
    const received = await local.balance(local.usdc, local.recipient.address)
    await withServer(
      x402Server({
        chain: local.evmChain,
        rpcUrl: local.evmUrl,
        account: local.recipient,
        currency: local.usdc,
      }),
      async (origin) => {
        await printResponse(await run(`${origin}/api/paid`))
      },
    )
    assert.equal(await local.balance(local.usdc, local.recipient.address), received + 100_000n)
    assert.equal(await local.balance(local.usdc, local.payer.address), 0n)
  }
  const selected = process.argv[2]
  if (selected && !(selected in scenarios)) throw new Error('Unknown example')
  for (const [name, run] of Object.entries(scenarios)) {
    if (selected && selected !== name) continue
    console.log(`Running ${name}`)
    await run()
    console.log(`Verified ${name}.`)
  }
}).catch(failed)
