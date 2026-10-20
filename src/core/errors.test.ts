import { describe, expect, test } from 'vitest'
import {
  DisposedError,
  FundingError,
  FundingRecoveryError,
  InsufficientFundsError,
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
  MachineFetchError,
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
  shortMessage: string
  hint: string
}[] = [
  {
    name: 'MachineFetch.DisposedError',
    create: (options) => new DisposedError('failed', options),
    ancestors: [MachineFetchError],
    shortMessage: 'failed',
    hint: 'Create a new client.',
  },
  {
    name: 'Errors.InvalidConfigurationError',
    create: (options) => new InvalidConfigurationError('failed', options),
    ancestors: [MachineFetchError],
    shortMessage: 'failed',
    hint: 'Fix the options or API usage.',
  },
  {
    name: 'Policy.InvalidPaymentError',
    create: (options) => new InvalidPaymentError('failed', options),
    ancestors: [PaymentPolicyError, MachineFetchError],
    shortMessage: 'failed',
    hint: 'The server sent a challenge that cannot be evaluated; do not pay it.',
  },
  {
    name: 'Policy.LimitExceededError',
    create: (options) => new LimitExceededError('failed', options),
    ancestors: [PaymentPolicyError, MachineFetchError],
    shortMessage: 'failed',
    hint: 'Raise `maxPayment`, or skip the request.',
  },
  {
    name: 'Funder.FundingError',
    create: (options) => new FundingError('failed', options),
    ancestors: [MachineFetchError],
    shortMessage: 'failed',
    hint: 'Retry under the same operation ID.',
  },
  {
    name: 'Funder.NoRouteError',
    create: (options) => new NoRouteError('failed', options),
    ancestors: [FundingError, MachineFetchError],
    shortMessage: 'failed',
    hint: 'Add a funder or route for the payment token.',
  },
  {
    name: 'Funder.InsufficientFundsError',
    create: (options) => new InsufficientFundsError('failed', options),
    ancestors: [FundingError, MachineFetchError],
    shortMessage: 'failed',
    hint: "Top up one of the funder's input tokens.",
  },
  {
    name: 'Funder.FundingRecoveryError',
    create: (options) => new FundingRecoveryError('op-1', options),
    ancestors: [FundingError, MachineFetchError],
    shortMessage: recoveryMessage,
    hint: 'Reconcile `error.operationId` before retrying.',
  },
  {
    name: 'Errors.OperationStoreError',
    create: (options) => new OperationStoreError('failed', options),
    ancestors: [MachineFetchError],
    shortMessage: 'failed',
    hint: 'Fix the store, then retry under the same operation ID.',
  },
]

describe('errors', () => {
  test.each(cases)('$name keeps its name, hint, cause, and ancestry', (expected) => {
    for (const options of [{ cause }, {}]) {
      const error = expected.create(options)
      const message = `${expected.shortMessage}\n\nHint: ${expected.hint}\n${docs}`

      expect(error.name).toBe(expected.name)
      expect(error).not.toHaveProperty('code')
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

  test.each(cases)('$name accepts omitted options', ({ create, name, hint }) => {
    const error = create(undefined as unknown as Options)
    expect(error.name).toBe(name)
    expect(error.hint).toBe(hint)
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
    for (const error of [new MachineFetchError('failed'), new MachineFetchError('failed', {})]) {
      expect(error.name).toBe('Errors.BaseError')
      expect(error.hint).toBeUndefined()
      expect(error.message).toBe(`failed\n\n${docs}`)
    }
  })

  test('a base error renders a supplied hint', () => {
    const error = new MachineFetchError('failed', { hint: 'Try again.' })
    expect(error.hint).toBe('Try again.')
    expect(error.message).toBe(`failed\n\nHint: Try again.\n${docs}`)
  })

  test('a custom funder can replace the FundingError hint', () => {
    const error = new FundingError('failed', { hint: 'Fund the wallet manually.' })
    expect(error.hint).toBe('Fund the wallet manually.')
    expect(error.message).toBe(`failed\n\nHint: Fund the wallet manually.\n${docs}`)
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
    expect(error.hint).toBe('Reconcile `error.operationId` before retrying.')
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
          return error.shortMessage
        default:
          return error.name
      }
    }
    expect(label(new FundingRecoveryError('op-1') as MachineFetchErrorType)).toBe('op-1')
    expect(label(new LimitExceededError('over') as MachineFetchErrorType)).toBe('over')
    expect(label(new DisposedError('gone') as MachineFetchErrorType)).toBe(
      'MachineFetch.DisposedError',
    )
  })
})
