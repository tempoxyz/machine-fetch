import { describe, expect, test } from 'vitest'
import * as root from '../index.js'
import {
  DisposedError,
  FundingError,
  FundingRecoveryError,
  InsufficientFundsError,
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
  MachineFetchError,
  type MachineFetchErrorCode,
  type MachineFetchErrorType,
  NoRouteError,
  OperationStoreError,
  PaymentPolicyError,
} from './errors.js'

type ErrorClass = abstract new (...args: never[]) => MachineFetchError
type Options = { cause?: unknown; details?: string; metaMessages?: readonly string[] }

const classes: readonly ErrorClass[] = [
  MachineFetchError,
  DisposedError,
  InvalidConfigurationError,
  PaymentPolicyError,
  InvalidPaymentError,
  LimitExceededError,
  FundingError,
  NoRouteError,
  InsufficientFundsError,
  FundingRecoveryError,
  OperationStoreError,
]

const docs = 'Docs: https://github.com/tempoxyz/machine-fetch#typed-errors'
const cause = new Error('upstream secret')
const recoveryMessage = 'Funding state is ambiguous; reconcile operation op-1 before retrying'

const cases: readonly {
  name: string
  create(options: Options): MachineFetchError
  ancestors: readonly ErrorClass[]
  code: MachineFetchErrorCode
  shortMessage: string
  hint: string
}[] = [
  {
    name: 'MachineFetch.DisposedError',
    create: (options) => new DisposedError('failed', options),
    ancestors: [MachineFetchError],
    code: 'DISPOSED',
    shortMessage: 'failed',
    hint: 'Create a new client.',
  },
  {
    name: 'Errors.InvalidConfigurationError',
    create: (options) => new InvalidConfigurationError('failed', options),
    ancestors: [MachineFetchError],
    code: 'INVALID_CONFIGURATION',
    shortMessage: 'failed',
    hint: 'Fix the options or API usage.',
  },
  {
    name: 'Policy.InvalidPaymentError',
    create: (options) => new InvalidPaymentError('failed', options),
    ancestors: [PaymentPolicyError, MachineFetchError],
    code: 'INVALID_PAYMENT',
    shortMessage: 'failed',
    hint: 'The server sent a challenge that cannot be evaluated; do not pay it.',
  },
  {
    name: 'Policy.LimitExceededError',
    create: (options) => new LimitExceededError('failed', options),
    ancestors: [PaymentPolicyError, MachineFetchError],
    code: 'LIMIT_EXCEEDED',
    shortMessage: 'failed',
    hint: 'Raise `maxPayment`, or skip the request.',
  },
  {
    name: 'Funder.FundingError',
    create: (options) => new FundingError('failed', options),
    ancestors: [MachineFetchError],
    code: 'FUNDING_FAILED',
    shortMessage: 'failed',
    hint: 'Retry under the same operation ID.',
  },
  {
    name: 'Funder.NoRouteError',
    create: (options) => new NoRouteError('failed', options),
    ancestors: [FundingError, MachineFetchError],
    code: 'NO_ROUTE',
    shortMessage: 'failed',
    hint: 'Add a funder or route for the payment token.',
  },
  {
    name: 'Funder.InsufficientFundsError',
    create: (options) => new InsufficientFundsError('failed', options),
    ancestors: [FundingError, MachineFetchError],
    code: 'INSUFFICIENT_FUNDS',
    shortMessage: 'failed',
    hint: "Top up one of the funder's input tokens.",
  },
  {
    name: 'Funder.FundingRecoveryError',
    create: (options) => new FundingRecoveryError('op-1', options),
    ancestors: [FundingError, MachineFetchError],
    code: 'RECOVERY_REQUIRED',
    shortMessage: recoveryMessage,
    hint: 'Reconcile `error.operationId` before retrying.',
  },
  {
    name: 'Errors.OperationStoreError',
    create: (options) => new OperationStoreError('failed', options),
    ancestors: [MachineFetchError],
    code: 'STORE_FAILED',
    shortMessage: 'failed',
    hint: 'Fix the store, then retry under the same operation ID.',
  },
]

describe('errors', () => {
  test.each(cases)('$name keeps its name, code, hint, cause, and ancestry', (expected) => {
    for (const options of [{ cause }, {}]) {
      const error = expected.create(options)
      const message = `${expected.shortMessage}\n\nHint: ${expected.hint}\n${docs}`

      expect(error.name).toBe(expected.name)
      expect(error.code).toBe(expected.code)
      expect(error.shortMessage).toBe(expected.shortMessage)
      expect(error.hint).toBe(expected.hint)
      expect(error.docsUrl).toBe('https://github.com/tempoxyz/machine-fetch#typed-errors')
      expect(error.details).toBeUndefined()
      expect(error.metaMessages).toBeUndefined()
      expect(error.message).toBe(message)
      expect(error.cause).toBe(options.cause)
      expect(String(error)).toBe(`${expected.name}: ${message}`)
      expect(error).toBeInstanceOf(Error)
      for (const candidate of classes) {
        const own = Object.getPrototypeOf(error).constructor
        expect(error instanceof candidate).toBe(
          candidate === own || expected.ancestors.includes(candidate),
        )
      }
    }
  })

  test.each(cases)('$name accepts omitted options', ({ create, code }) => {
    const error = create(undefined as unknown as Options)
    expect(error.code).toBe(code)
    expect(error.cause).toBeUndefined()
  })

  test.each<{ name: string; options: Options; message: string }>([
    {
      name: 'context lines',
      options: { metaMessages: ['Asset: USDC', 'Limit: 0.25 USD'] },
      message: `failed\n\nAsset: USDC\nLimit: 0.25 USD\n\nHint: Fix the options or API usage.\n${docs}`,
    },
    {
      name: 'details',
      options: { details: 'chain 4217' },
      message: `failed\n\nHint: Fix the options or API usage.\n${docs}\nDetails: chain 4217`,
    },
    {
      name: 'empty context and details',
      options: { metaMessages: [], details: '' },
      message: `failed\n\nHint: Fix the options or API usage.\n${docs}`,
    },
  ])('the message renders $name', ({ options, message }) => {
    const error = new InvalidConfigurationError('failed', options)
    expect(error.message).toBe(message)
    expect(error.shortMessage).toBe('failed')
    expect(error.details).toBe(options.details)
    expect(error.metaMessages).toBe(options.metaMessages)
  })

  test('the message never copies the cause message', () => {
    const error = new FundingError('failed', { cause })
    expect(error.message).not.toContain('upstream secret')
    expect(error.cause).toBe(cause)
  })

  test('a base error without a hint omits the hint line', () => {
    const error = new MachineFetchError('failed', { code: 'DISPOSED' })
    expect(error.name).toBe('BaseError')
    expect(error.hint).toBeUndefined()
    expect(error.message).toBe(`failed\n\n${docs}`)
  })

  test.each<{ name: string; code: 'NO_ROUTE' | 'INSUFFICIENT_FUNDS' | 'RECOVERY_REQUIRED' }>([
    { name: 'no route', code: 'NO_ROUTE' },
    { name: 'insufficient funds', code: 'INSUFFICIENT_FUNDS' },
    { name: 'recovery', code: 'RECOVERY_REQUIRED' },
  ])('FundingError takes the hint of an explicit $name code', ({ code }) => {
    const error = new FundingError('failed', { code })
    const subclass = { NO_ROUTE: NoRouteError, INSUFFICIENT_FUNDS: InsufficientFundsError }
    expect(error.code).toBe(code)
    expect(error.hint).toBe(
      code === 'RECOVERY_REQUIRED'
        ? new FundingRecoveryError('op-1').hint
        : new subclass[code]('failed').hint,
    )
  })

  test.each<{
    name: string
    options?: ConstructorParameters<typeof FundingRecoveryError>[1]
    shortMessage: string
    reference: string | undefined
    cause: unknown
  }>([
    {
      name: 'omitted options',
      shortMessage: recoveryMessage,
      reference: undefined,
      cause: undefined,
    },
    {
      name: 'a provider reference and cause',
      options: { reference: 'action-1', cause },
      shortMessage: recoveryMessage,
      reference: 'action-1',
      cause,
    },
    {
      name: 'a custom message',
      options: { message: 'Relay status is unknown' },
      shortMessage: 'Relay status is unknown',
      reference: undefined,
      cause: undefined,
    },
  ])('FundingRecoveryError keeps its operation with $name', (expected) => {
    const error = new FundingRecoveryError('op-1', expected.options)

    expect(error.operationId).toBe('op-1')
    expect(error.reference).toBe(expected.reference)
    expect(error.shortMessage).toBe(expected.shortMessage)
    expect(error.cause).toBe(expected.cause)
    expect(error.code).toBe('RECOVERY_REQUIRED')
  })

  describe('walk', () => {
    const socket = new TypeError('socket closed')
    const store = new OperationStoreError('write failed', { cause: socket })
    const recovery = new FundingRecoveryError('op-1', { cause: store })

    test('returns the deepest cause without a matcher', () => {
      expect(recovery.walk()).toBe(socket)
      expect(new LimitExceededError('over').walk()).toBeInstanceOf(LimitExceededError)
    })

    test('returns the first error a matcher accepts, starting with itself', () => {
      expect(recovery.walk((e) => e instanceof MachineFetchError)).toBe(recovery)
      expect(recovery.walk((e) => e instanceof OperationStoreError)).toBe(store)
      expect(recovery.walk((e) => e instanceof TypeError)).toBe(socket)
    })

    test('returns undefined when no error in the chain matches', () => {
      expect(recovery.walk((e) => e instanceof DisposedError)).toBeUndefined()
    })

    test('stops at a non-Error cause', () => {
      const error = new FundingError('failed', { cause: 'reason' })
      expect(error.walk()).toBe('reason')
      expect(error.walk((e) => e === 'reason')).toBe('reason')
    })
  })

  test('MachineFetchErrorType narrows by name', () => {
    const label = (error: MachineFetchErrorType) => {
      switch (error.name) {
        case 'Funder.FundingRecoveryError':
          return error.operationId
        case 'Policy.LimitExceededError':
          return error.code
        default:
          return error.name
      }
    }
    expect(label(new FundingRecoveryError('op-1') as MachineFetchErrorType)).toBe('op-1')
    expect(label(new LimitExceededError('over') as MachineFetchErrorType)).toBe('LIMIT_EXCEEDED')
    expect(label(new DisposedError('gone') as MachineFetchErrorType)).toBe(
      'MachineFetch.DisposedError',
    )
  })

  test('the package root exports the core functions and every error class', () => {
    expect(Object.keys(root).sort()).toEqual([
      'DisposedError',
      'FundingError',
      'FundingRecoveryError',
      'InsufficientFundsError',
      'InvalidConfigurationError',
      'InvalidPaymentError',
      'LimitExceededError',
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
