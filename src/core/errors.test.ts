import { describe, expect, test } from 'vitest'
import {
  FundingError,
  InsufficientFundsError,
  MachineFetchError,
  NoRouteError,
  OperationStoreError,
  PaymentPolicyError,
} from './errors.js'

type ErrorClass = typeof MachineFetchError

const classes: readonly ErrorClass[] = [
  MachineFetchError,
  PaymentPolicyError,
  FundingError,
  NoRouteError,
  InsufficientFundsError,
  OperationStoreError,
]

describe('errors', () => {
  test.each<{ name: string; type: ErrorClass; ancestors: readonly ErrorClass[] }>([
    { name: 'MachineFetchError', type: MachineFetchError, ancestors: [] },
    { name: 'PaymentPolicyError', type: PaymentPolicyError, ancestors: [MachineFetchError] },
    { name: 'FundingError', type: FundingError, ancestors: [MachineFetchError] },
    { name: 'NoRouteError', type: NoRouteError, ancestors: [FundingError, MachineFetchError] },
    {
      name: 'InsufficientFundsError',
      type: InsufficientFundsError,
      ancestors: [FundingError, MachineFetchError],
    },
    { name: 'OperationStoreError', type: OperationStoreError, ancestors: [MachineFetchError] },
  ])('$name keeps its name, message, cause, and ancestry', ({ name, type, ancestors }) => {
    const cause = new Error('upstream')
    const error = new type('failed', { cause })

    expect(error.name).toBe(name)
    expect(error.message).toBe('failed')
    expect(error.cause).toBe(cause)
    expect(String(error)).toBe(`${name}: failed`)
    expect(error).toBeInstanceOf(Error)
    for (const candidate of classes)
      expect(error instanceof candidate).toBe(candidate === type || ancestors.includes(candidate))
  })
})
