import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { version } from '../version.js'
import {
  BaseError,
  DisposedError,
  type ErrorType,
  FundingError,
  FundingLimitError,
  FundingRecoveryError,
  InsufficientFundsError,
  InvalidConfigurationError,
  InvalidPaymentError,
  LimitExceededError,
  NoRouteError,
  OperationStoreError,
  PaymentPolicyError,
  SourceBalanceError,
} from './errors.js'
import { cheapestRefusal } from './refusals.js'

type ErrorClass = abstract new (...args: never[]) => BaseError
type Options = { cause?: unknown; details?: string; metaMessages?: readonly string[] }

const classes: readonly ErrorClass[] = [
  BaseError,
  DisposedError,
  InvalidConfigurationError,
  PaymentPolicyError,
  InvalidPaymentError,
  LimitExceededError,
  FundingError,
  NoRouteError,
  InsufficientFundsError,
  FundingLimitError,
  SourceBalanceError,
  FundingRecoveryError,
  OperationStoreError,
]

const reference = 'https://github.com/tempoxyz/machine-fetch/blob/main/docs/API.md'
// The anchor GitHub gives the heading `class <name>` in docs/API.md.
const docsUrl = (name: string) => `${reference}#class-${name.toLowerCase().replaceAll('.', '')}`
const footer = (name: string) => `Docs: ${docsUrl(name)}\nVersion: machine-fetch@${version}`
const docs = footer('Errors.InvalidConfigurationError')
const cause = new Error('upstream secret')
const recoveryMessage = 'Funding state is ambiguous; reconcile operation op-1 before retrying'
const usdc = { network: 'eip155:4217', asset: '0x20c0' }
const limitMessage = 'Funding needs 7 atomic units of 0x20c0 on eip155:4217, above the 5 allowed'
const limitHint =
  'Raise `maxFundingSpend` for `error.asset` to at least `error.required`, or skip the request.'
const balanceMessage =
  'Funding needs 7 atomic units of 0x20c0 on eip155:4217; the funding account holds 2'
const balanceHint =
  'Top up the funding account with `error.required - error.held` of `error.asset`, then retry.'

const cases: readonly {
  name: string
  create(options: Options): BaseError
  ancestors: readonly ErrorClass[]
  shortMessage: string
  hint: string
}[] = [
  {
    name: 'MachineFetch.DisposedError',
    create: (options) => new DisposedError('failed', options),
    ancestors: [BaseError],
    shortMessage: 'failed',
    hint: 'Create a new client.',
  },
  {
    name: 'Errors.InvalidConfigurationError',
    create: (options) => new InvalidConfigurationError('failed', options),
    ancestors: [BaseError],
    shortMessage: 'failed',
    hint: 'Fix the options or API usage.',
  },
  {
    name: 'Policy.InvalidPaymentError',
    create: (options) => new InvalidPaymentError('failed', options),
    ancestors: [PaymentPolicyError, BaseError],
    shortMessage: 'failed',
    hint: 'The server sent a challenge that cannot be evaluated; do not pay it.',
  },
  {
    name: 'Policy.LimitExceededError',
    create: (options) => new LimitExceededError('failed', options),
    ancestors: [PaymentPolicyError, BaseError],
    shortMessage: 'failed',
    hint: 'Raise `maxPayment`, or skip the request.',
  },
  {
    name: 'Funder.FundingError',
    create: (options) => new FundingError('failed', options),
    ancestors: [BaseError],
    shortMessage: 'failed',
    hint: 'Retry under the same operation ID.',
  },
  {
    name: 'Funder.NoRouteError',
    create: (options) => new NoRouteError('failed', options),
    ancestors: [FundingError, BaseError],
    shortMessage: 'failed',
    hint: 'Add a funder or route for the payment token.',
  },
  {
    name: 'Funder.InsufficientFundsError',
    create: (options) => new InsufficientFundsError('failed', options),
    ancestors: [FundingError, BaseError],
    shortMessage: 'failed',
    hint: "Top up one of the funder's input tokens.",
  },
  {
    name: 'Funder.FundingLimitError',
    create: (options) => new FundingLimitError({ ...usdc, required: 7n, limit: 5n }, options),
    ancestors: [FundingError, BaseError],
    shortMessage: limitMessage,
    hint: limitHint,
  },
  {
    name: 'Funder.SourceBalanceError',
    create: (options) => new SourceBalanceError({ ...usdc, required: 7n, held: 2n }, options),
    ancestors: [InsufficientFundsError, FundingError, BaseError],
    shortMessage: balanceMessage,
    hint: balanceHint,
  },
  {
    name: 'Funder.FundingRecoveryError',
    create: (options) => new FundingRecoveryError('op-1', options),
    ancestors: [FundingError, BaseError],
    shortMessage: recoveryMessage,
    hint: 'Reconcile `error.operationId` before retrying.',
  },
  {
    name: 'Errors.OperationStoreError',
    create: (options) => new OperationStoreError('failed', options),
    ancestors: [BaseError],
    shortMessage: 'failed',
    hint: 'Fix the store, then retry under the same operation ID.',
  },
]

describe('errors', () => {
  test.each(cases)('$name keeps its name, hint, cause, and ancestry', (expected) => {
    for (const options of [{ cause }, {}]) {
      const error = expected.create(options)
      const message = `${expected.shortMessage}\n\nHint: ${expected.hint}\n${footer(expected.name)}`

      expect(error.name).toBe(expected.name)
      expect(error).not.toHaveProperty('code')
      expect(error.shortMessage).toBe(expected.shortMessage)
      expect(error.hint).toBe(expected.hint)
      expect(error.docsUrl).toBe(docsUrl(expected.name))
      expect(error.version).toBe(`machine-fetch@${version}`)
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

  test.each([
    ...cases.map(({ name }) => name),
    'Errors.BaseError',
    'Policy.PaymentPolicyError',
    'CrossChainFunder.OperationMismatchError',
  ])('%s links to its heading in docs/API.md', (name) => {
    const api = readFileSync(new URL('../../docs/API.md', import.meta.url), 'utf8')
    expect(api).toContain(`#### \`class ${name}\``)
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
      message: `failed\n\nHint: Fix the options or API usage.\nDetails: chain 4217\n${docs}`,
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
    for (const error of [new BaseError('failed'), new BaseError('failed', {})]) {
      expect(error.name).toBe('Errors.BaseError')
      expect(error.hint).toBeUndefined()
      expect(error.message).toBe(`failed\n\n${footer('Errors.BaseError')}`)
    }
  })

  test('a base error renders a supplied hint', () => {
    const error = new BaseError('failed', { hint: 'Try again.' })
    expect(error.hint).toBe('Try again.')
    expect(error.message).toBe(`failed\n\nHint: Try again.\n${footer('Errors.BaseError')}`)
  })

  test('a custom funder can replace the FundingError hint', () => {
    const error = new FundingError('failed', { hint: 'Fund the wallet manually.' })
    expect(error.hint).toBe('Fund the wallet manually.')
    expect(error.message).toBe(
      `failed\n\nHint: Fund the wallet manually.\n${footer('Funder.FundingError')}`,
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
    expect(error.hint).toBe('Reconcile `error.operationId` before retrying.')
  })

  test('FundingLimitError names the setting that bounds it', () => {
    const policy = new FundingLimitError({ ...usdc, required: 7n, limit: 5n })
    expect(policy.setting).toBe('maxFundingSpend')
    expect(policy.hint).toBe(limitHint)
    const explicit = new FundingLimitError({ ...usdc, required: 7n, limit: 5n, setting: undefined })
    expect(explicit.setting).toBe('maxFundingSpend')
    const key = new FundingLimitError({ ...usdc, required: 7n, limit: 5n, setting: 'spendLimit' })
    expect(key.setting).toBe('spendLimit')
    expect(key.hint).toBe(
      "Raise the signer's spending limit for `error.asset` to at least `error.required`, or hold the payment token.",
    )
    const hinted = new FundingLimitError(
      { ...usdc, required: 7n, limit: 5n, setting: 'spendLimit' },
      { hint: 'Raise the key limit.' },
    )
    expect(hinted.hint).toBe('Raise the key limit.')
  })

  test('InsufficientFundsError takes a hint', () => {
    expect(new InsufficientFundsError('short', { hint: 'Add USDC.' }).hint).toBe('Add USDC.')
  })

  test.each([
    {
      name: 'FundingLimitError',
      create: (options?: { message?: string; hint?: string }) =>
        new FundingLimitError({ ...usdc, required: 7n, limit: 5n }, options),
      fields: { ...usdc, required: 7n, limit: 5n },
      shortMessage: limitMessage,
      hint: limitHint,
    },
    {
      name: 'SourceBalanceError',
      create: (options?: { message?: string; hint?: string }) =>
        new SourceBalanceError({ ...usdc, required: 7n, held: 2n }, options),
      fields: { ...usdc, required: 7n, held: 2n },
      shortMessage: balanceMessage,
      hint: balanceHint,
    },
  ])('$name carries its amounts and takes a message and hint', (expected) => {
    const error = expected.create()
    expect(error).toMatchObject({ ...expected.fields, shortMessage: expected.shortMessage })
    expect(error.hint).toBe(expected.hint)
    const custom = expected.create({ message: 'Route declined', hint: 'Do this.' })
    expect(custom).toMatchObject({ ...expected.fields, shortMessage: 'Route declined' })
    expect(custom.hint).toBe('Do this.')
  })

  describe('cheapestRefusal', () => {
    const limit = (required: bigint) => new FundingLimitError({ ...usdc, required, limit: 1n })
    const short = (required: bigint) => new SourceBalanceError({ ...usdc, required, held: 0n })
    const noRoute = (...causes: unknown[]) =>
      new NoRouteError('none', {
        cause: causes.length === 1 ? causes[0] : new AggregateError(causes, 'quotes'),
      })

    test('returns undefined without a refusal', () => {
      for (const error of [undefined, 'failed', new Error('failed'), noRoute(new Error('x'))])
        expect(cheapestRefusal(error)).toBeUndefined()
    })

    test('finds the error itself, a cause, and aggregated causes at any depth', () => {
      const own = limit(3n)
      expect(cheapestRefusal(own)).toBe(own)
      const nested = short(4n)
      expect(cheapestRefusal(noRoute(new FundingError('wrapped', { cause: nested })))).toBe(nested)
      const deep = limit(2n)
      const error = noRoute(limit(5n), new AggregateError([new Error('x'), deep], 'inner'))
      expect(cheapestRefusal(error)).toBe(deep)
    })

    test('prefers a limit refusal over a balance refusal needing less', () => {
      const cheapLimit = limit(9n)
      const error = noRoute(short(1n), limit(10n), cheapLimit)
      expect(cheapestRefusal(error)).toBe(cheapLimit)
    })

    test('narrows to one kind of refusal', () => {
      const least = short(2n)
      const error = noRoute(limit(1n), short(3n), least)
      expect(cheapestRefusal(error, SourceBalanceError)).toBe(least)
      expect(cheapestRefusal(error, FundingLimitError)?.required).toBe(1n)
      expect(cheapestRefusal(noRoute(short(1n)), FundingLimitError)).toBeUndefined()
      expect(cheapestRefusal(noRoute(short(1n)), undefined)?.required).toBe(1n)
    })

    test('never compares amounts in different assets', () => {
      const eth = { network: 'eip155:8453', asset: '0x0000000000000000000000000000000000000000' }
      const wei = new FundingLimitError({ ...eth, required: 2n, limit: 0n })
      const cheapUsdc = limit(5n)
      const error = noRoute(limit(9n), wei, cheapUsdc)
      // The first refusal names USDC, so only USDC refusals compete; 2 wei is not cheaper.
      expect(cheapestRefusal(error)).toBe(cheapUsdc)
      expect(cheapestRefusal(error, undefined, eth)).toBe(wei)
      expect(cheapestRefusal(error, FundingLimitError, usdc)).toBe(cheapUsdc)
      expect(cheapestRefusal(error, SourceBalanceError, usdc)).toBeUndefined()
      expect(cheapestRefusal(error, undefined, { ...usdc, network: 'eip155:1' })).toBeUndefined()
      // With no limit refusal in the asset, its balance refusal is the answer.
      const held = short(1n)
      expect(cheapestRefusal(noRoute(wei, held), undefined, usdc)).toBe(held)
    })

    test('keeps the first of equal refusals', () => {
      const first = short(2n)
      expect(cheapestRefusal(noRoute(first, short(2n)))).toBe(first)
      const firstLimit = limit(2n)
      expect(cheapestRefusal(noRoute(firstLimit, limit(2n)))).toBe(firstLimit)
    })

    test('visits each error once, even in a cycle', () => {
      const refusal = limit(4n)
      const loop = new FundingError('loop', { cause: refusal })
      Object.defineProperty(refusal, 'cause', { value: loop })
      const twice = new AggregateError([refusal, refusal], 'twice')
      expect(cheapestRefusal(twice)).toBe(refusal)
    })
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
      expect(recovery.walk((e) => e instanceof BaseError)).toBe(recovery)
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

  test('ErrorType narrows by name', () => {
    const label = (error: ErrorType) => {
      switch (error.name) {
        case 'Funder.FundingRecoveryError':
          return error.operationId
        case 'Policy.LimitExceededError':
          return error.shortMessage
        default:
          return error.name
      }
    }
    expect(label(new FundingRecoveryError('op-1') as ErrorType)).toBe('op-1')
    expect(label(new LimitExceededError('over') as ErrorType)).toBe('over')
    expect(label(new DisposedError('gone') as ErrorType)).toBe('MachineFetch.DisposedError')
  })
})
