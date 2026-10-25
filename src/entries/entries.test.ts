import { describe, expect, test } from 'vitest'
import {
  fromMppx,
  mppxCreateCredential,
  mppxExtension,
  mppxFetch,
  mppxRequirement,
} from '../adapters/mppx.js'
import { fromX402, x402Fetch, x402Requirement } from '../adapters/x402.js'
import * as errors from '../core/errors.js'
import { machineFetchFrom } from '../core/machine-fetch.js'
import { fundPayment, planPayment } from '../core/prepare.js'
import * as refusals from '../core/refusals.js'
import { crossChainFunder } from '../funders/cross-chain.js'
import { evmFunder, evmRoute } from '../funders/evm.js'
import { evmAmount, evmTokenAccount } from '../funders/tokens.js'
import * as root from '../index.js'
import { privyCrossChainRoute, privyEvmRoute } from '../routes/privy.js'
import { relayProtocolRoute } from '../routes/relay-protocol.js'
import { stargateRoute, tempoUsdce } from '../routes/stargate.js'
import { fileStore } from '../stores/file.js'
import { localStorageStore } from '../stores/local-storage.js'
import { memoryStore } from '../stores/memory.js'
import * as crossChain from './cross-chain.js'
import * as evm from './evm.js'
import * as mppx from './mppx.js'
import * as privy from './privy.js'
import * as relay from './relay.js'
import * as stargate from './stargate.js'
import * as file from './stores/file.js'
import * as localStorage from './stores/local-storage.js'
import * as memory from './stores/memory.js'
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
      Errors: {
        BaseError: errors.MachineFetchError,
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
        create: mppxFetch,
        from: machineFetchFrom,
      },
      Payment: { fund: fundPayment, plan: planPayment },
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
    modules: { X402Fetch: { client: fromX402, from: x402Fetch, requirement: x402Requirement } },
  },
  {
    name: 'machine-fetch/evm',
    entry: evm,
    modules: {
      Evm: { amount: evmAmount, tokenAccount: evmTokenAccount },
      EvmFunder: { create: evmFunder },
      EvmRoute: { from: evmRoute },
    },
  },
  {
    name: 'machine-fetch/cross-chain',
    entry: crossChain,
    modules: { CrossChain: {}, CrossChainFunder: { create: crossChainFunder } },
  },
  {
    name: 'machine-fetch/relay',
    entry: relay,
    modules: { RelayProtocolRoute: { create: relayProtocolRoute } },
  },
  {
    name: 'machine-fetch/stargate',
    entry: stargate,
    modules: { StargateRoute: { create: stargateRoute, tempoUsdce } },
  },
  {
    name: 'machine-fetch/privy',
    entry: privy,
    modules: { PrivyRoute: { crossChain: privyCrossChainRoute, evm: privyEvmRoute } },
  },
  {
    name: 'machine-fetch/stores/memory',
    entry: memory,
    modules: { MemoryStore: { create: memoryStore } },
  },
  {
    name: 'machine-fetch/stores/local-storage',
    entry: localStorage,
    modules: { LocalStorageStore: { create: localStorageStore } },
  },
  { name: 'machine-fetch/stores/file', entry: file, modules: { FileStore: { create: fileStore } } },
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
