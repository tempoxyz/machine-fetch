import { describe, expect, test } from 'vitest'
import * as root from '../index.js'
import {
  FundingError,
  FundingRecoveryError,
  InsufficientFundsError,
  MachineFetchError,
  type MachineFetchErrorCode,
  NoRouteError,
  OperationStoreError,
  PaymentPolicyError,
} from './errors.js'

type ErrorClass = abstract new (...args: never[]) => MachineFetchError
type Options = { cause?: unknown }

const classes: readonly ErrorClass[] = [
  MachineFetchError,
  PaymentPolicyError,
  FundingError,
  NoRouteError,
  InsufficientFundsError,
  FundingRecoveryError,
  OperationStoreError,
]

const cause = new Error('upstream')
const recoveryMessage = 'Funding state is ambiguous; reconcile operation op-1 before retrying'

describe('errors', () => {
  test.each<{
    name: string
    create(options: Options): MachineFetchError
    type: ErrorClass
    ancestors: readonly ErrorClass[]
    code: MachineFetchErrorCode
    message: string
  }>([
    {
      name: 'MachineFetchError',
      create: (options) => new MachineFetchError('failed', { ...options, code: 'DISPOSED' }),
      type: MachineFetchError,
      ancestors: [],
      code: 'DISPOSED',
      message: 'failed',
    },
    ...(['INVALID_CONFIGURATION', 'INVALID_PAYMENT', 'LIMIT_EXCEEDED'] as const).map((code) => ({
      name: 'PaymentPolicyError',
      create: (options: Options) => new PaymentPolicyError('failed', { ...options, code }),
      type: PaymentPolicyError,
      ancestors: [MachineFetchError],
      code,
      message: 'failed',
    })),
    {
      name: 'FundingError',
      create: (options) => new FundingError('failed', options),
      type: FundingError,
      ancestors: [MachineFetchError],
      code: 'FUNDING_FAILED',
      message: 'failed',
    },
    ...(['INVALID_CONFIGURATION', 'NO_ROUTE', 'RECOVERY_REQUIRED'] as const).map((code) => ({
      name: 'FundingError',
      create: (options: Options) => new FundingError('failed', { ...options, code }),
      type: FundingError,
      ancestors: [MachineFetchError],
      code,
      message: 'failed',
    })),
    {
      name: 'NoRouteError',
      create: (options) => new NoRouteError('failed', options),
      type: NoRouteError,
      ancestors: [FundingError, MachineFetchError],
      code: 'NO_ROUTE',
      message: 'failed',
    },
    {
      name: 'InsufficientFundsError',
      create: (options) => new InsufficientFundsError('failed', options),
      type: InsufficientFundsError,
      ancestors: [FundingError, MachineFetchError],
      code: 'INSUFFICIENT_FUNDS',
      message: 'failed',
    },
    {
      name: 'FundingRecoveryError',
      create: (options) => new FundingRecoveryError('op-1', options),
      type: FundingRecoveryError,
      ancestors: [FundingError, MachineFetchError],
      code: 'RECOVERY_REQUIRED',
      message: recoveryMessage,
    },
    {
      name: 'OperationStoreError',
      create: (options) => new OperationStoreError('failed', options),
      type: OperationStoreError,
      ancestors: [MachineFetchError],
      code: 'STORE_FAILED',
      message: 'failed',
    },
  ])('$name with $code keeps its name, message, cause, and ancestry', (expected) => {
    for (const options of [{ cause }, {}]) {
      const error = expected.create(options)

      expect(error.name).toBe(expected.name)
      expect(error.code).toBe(expected.code)
      expect(error.message).toBe(expected.message)
      expect(error.cause).toBe(options.cause)
      expect(String(error)).toBe(`${expected.name}: ${expected.message}`)
      expect(error).toBeInstanceOf(Error)
      for (const candidate of classes)
        expect(error instanceof candidate).toBe(
          candidate === expected.type || expected.ancestors.includes(candidate),
        )
    }
  })

  test.each([
    { name: 'FundingError', create: () => new FundingError('failed'), code: 'FUNDING_FAILED' },
    { name: 'NoRouteError', create: () => new NoRouteError('failed'), code: 'NO_ROUTE' },
    {
      name: 'InsufficientFundsError',
      create: () => new InsufficientFundsError('failed'),
      code: 'INSUFFICIENT_FUNDS',
    },
    {
      name: 'OperationStoreError',
      create: () => new OperationStoreError('failed'),
      code: 'STORE_FAILED',
    },
  ])('$name accepts omitted options', ({ create, code }) => {
    const error = create()
    expect(error.code).toBe(code)
    expect(error.cause).toBeUndefined()
  })

  test.each<{
    name: string
    options?: ConstructorParameters<typeof FundingRecoveryError>[1]
    message: string
    reference: string | undefined
    cause: unknown
  }>([
    { name: 'omitted options', message: recoveryMessage, reference: undefined, cause: undefined },
    {
      name: 'a provider reference and cause',
      options: { reference: 'action-1', cause },
      message: recoveryMessage,
      reference: 'action-1',
      cause,
    },
    {
      name: 'a custom message',
      options: { message: 'Relay status is unknown' },
      message: 'Relay status is unknown',
      reference: undefined,
      cause: undefined,
    },
  ])('FundingRecoveryError keeps its operation with $name', (expected) => {
    const error = new FundingRecoveryError('op-1', expected.options)

    expect(error.operationId).toBe('op-1')
    expect(error.reference).toBe(expected.reference)
    expect(error.message).toBe(expected.message)
    expect(error.cause).toBe(expected.cause)
    expect(error.code).toBe('RECOVERY_REQUIRED')
  })

  test('the package root exports the core functions and every error class', () => {
    expect(Object.keys(root).sort()).toEqual([
      'FundingError',
      'FundingRecoveryError',
      'InsufficientFundsError',
      'MachineFetchError',
      'NoRouteError',
      'OperationStoreError',
      'PaymentPolicyError',
      'fundPayment',
      'machineFetch',
      'planPayment',
    ])
    expect(root.FundingRecoveryError).toBe(FundingRecoveryError)
  })
})
