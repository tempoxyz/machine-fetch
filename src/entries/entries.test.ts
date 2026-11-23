import { describe, expect, test } from 'vitest'
import { fromMppx, mppxCreateCredential, mppxExtension, mppxRequirement } from '../adapters/mppx.js'
import { fromX402, x402Requirement } from '../adapters/x402.js'
import { createBudget } from '../core/budget.js'
import * as errors from '../core/errors.js'
import { machineFetch } from '../core/machine-fetch.js'
import { fundPayment, planPayment, quotePayment } from '../core/prepare.js'
import { readReceipt } from '../core/receipt.js'
import * as refusals from '../core/refusals.js'
import { requirementKey } from '../core/validate.js'
import { crossChainFunder, OperationMismatchError } from '../funders/cross-chain.js'
import { evmFunder, evmRoute } from '../funders/evm.js'
import { evmAmount, evmToken, evmTokenAccount } from '../funders/tokens.js'
import * as root from '../index.js'
import { privyCrossChainRoute, privyEvmRoute } from '../routes/privy.js'
import { relayProtocolRoute } from '../routes/relay-protocol.js'
import { stargateRoute, tempoUsdce } from '../routes/stargate.js'
import { fileStore } from '../stores/file.js'
import { FileStore as unsupportedFileStore } from '../stores/file-unsupported.js'
import { localStorageStore } from '../stores/local-storage.js'
import { memoryStore } from '../stores/memory.js'
import { deserialize, maxMetadataBytes, serialize } from '../stores/serialization.js'
import * as crossChain from './cross-chain.js'
import * as evm from './evm.js'
import * as mppx from './mppx.js'
import * as stores from './stores.js'
import * as storesPortable from './stores-portable.js'
import * as x402 from './x402.js'

/** Every published module and the implementation each of its runtime members aliases. */
const entries: readonly {
  name: string
  entry: Record<string, Record<string, unknown>>
  modules: Record<string, Record<string, unknown>>
}[] = [
  {
    name: 'machine-fetch',
    entry: root,
    modules: {
      Budget: { create: createBudget },
      Errors: {
        BaseError: errors.BaseError,
        InvalidConfigurationError: errors.InvalidConfigurationError,
        OperationStoreError: errors.OperationStoreError,
      },
      Funder: {
        cheapestRefusal: refusals.cheapestRefusal,
        FundingError: errors.FundingError,
        FundingLimitError: errors.FundingLimitError,
        FundingRecoveryError: errors.FundingRecoveryError,
        InsufficientFundsError: errors.InsufficientFundsError,
        NoRouteError: errors.NoRouteError,
        SourceBalanceError: errors.SourceBalanceError,
      },
      MachineFetch: {
        DisposedError: errors.DisposedError,
        create: machineFetch,
        receipt: readReceipt,
      },
      Payment: {
        fund: fundPayment,
        plan: planPayment,
        quote: quotePayment,
        requirementKey,
      },
      Policy: {
        InvalidPaymentError: errors.InvalidPaymentError,
        LimitExceededError: errors.LimitExceededError,
        PaymentPolicyError: errors.PaymentPolicyError,
      },
    },
  },
  {
    name: 'machine-fetch/mppx',
    entry: mppx,
    modules: {
      MppxFetch: {
        client: fromMppx,
        createCredential: mppxCreateCredential,
        extension: mppxExtension,
        requirement: mppxRequirement,
      },
    },
  },
  {
    name: 'machine-fetch/x402',
    entry: x402,
    modules: { X402Fetch: { client: fromX402, requirement: x402Requirement } },
  },
  {
    name: 'machine-fetch/evm',
    entry: evm,
    modules: {
      Evm: { amount: evmAmount, token: evmToken, tokenAccount: evmTokenAccount },
      EvmFunder: { create: evmFunder },
      EvmRoute: { from: evmRoute },
    },
  },
  {
    name: 'machine-fetch/cross-chain',
    entry: crossChain,
    modules: {
      CrossChain: {},
      CrossChainFunder: { create: crossChainFunder, OperationMismatchError },
      PrivyRoute: { crossChain: privyCrossChainRoute, evm: privyEvmRoute },
      RelayProtocolRoute: { create: relayProtocolRoute },
      StargateRoute: { create: stargateRoute, tempoUsdce },
    },
  },
  {
    name: 'machine-fetch/stores',
    entry: stores,
    modules: {
      FileStore: { create: fileStore },
      LocalStorageStore: { create: localStorageStore },
      MemoryStore: { create: memoryStore },
      OperationStore: { deserialize, maxMetadataBytes, serialize },
    },
  },
]

describe('public modules', () => {
  test.each(entries)('$name exports exactly its modules and members', ({ entry, modules }) => {
    expect(Object.keys(entry).sort()).toEqual(Object.keys(modules).sort())
    for (const [name, members] of Object.entries(modules)) {
      const module = entry[name] as Record<string, unknown>
      expect(Object.keys(module).sort()).toEqual(Object.keys(members).sort())
      for (const [member, implementation] of Object.entries(members))
        expect(module[member]).toBe(implementation)
    }
  })
})

describe('machine-fetch/stores outside Node.js', () => {
  test('exports the same modules, with the FileStore stand-in', () => {
    const portable: Record<string, unknown> = { ...storesPortable }
    const node: Record<string, unknown> = { ...stores }
    expect(Object.keys(portable).sort()).toEqual(Object.keys(node).sort())
    for (const name of Object.keys(node).filter((name) => name !== 'FileStore'))
      expect(portable[name]).toBe(node[name])
    expect(storesPortable.FileStore).toBe(unsupportedFileStore)
    expect(Object.keys(storesPortable.FileStore)).toEqual(Object.keys(stores.FileStore))
  })

  test('FileStore.create throws a configuration error instead of touching the filesystem', () => {
    expect(() => storesPortable.FileStore.create({ directory: '/tmp/machine-fetch' })).toThrow(
      new errors.InvalidConfigurationError(
        'FileStore needs Node.js filesystem access; use MemoryStore, LocalStorageStore, or another operation store',
      ),
    )
  })
})
