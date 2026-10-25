import { describe, expect, test } from 'vitest'
import { readReceipt } from './receipt.js'

const hash = `0x${'Ab'.repeat(32)}`

function base64(value: unknown): string {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64')
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function response(headers: Record<string, string>): Response {
  return new Response(null, { headers })
}

describe('readReceipt', () => {
  test.each([
    {
      name: 'an MPP receipt with a transaction hash',
      headers: {
        'Payment-Receipt': base64url({ status: 'success', reference: hash, method: 'tempo' }),
      },
      expected: { protocol: 'mpp', reference: hash, transactionHash: hash },
    },
    {
      name: 'an MPP receipt with another reference',
      headers: { 'Payment-Receipt': base64url({ status: 'success', reference: 'pi_123' }) },
      expected: { protocol: 'mpp', reference: 'pi_123' },
    },
    {
      name: 'an x402 receipt',
      headers: {
        'PAYMENT-RESPONSE': base64({ success: true, transaction: hash, network: 'eip155:8453' }),
      },
      expected: { protocol: 'x402', reference: hash, transactionHash: hash },
    },
    {
      name: 'an x402 receipt with an empty transaction',
      headers: { 'PAYMENT-RESPONSE': base64({ success: true, transaction: '' }) },
      expected: { protocol: 'x402' },
    },
    {
      name: 'MPP over x402 when both are present',
      headers: {
        'Payment-Receipt': base64url({ status: 'success', reference: 'r' }),
        'PAYMENT-RESPONSE': base64({ success: true, transaction: hash }),
      },
      expected: { protocol: 'mpp', reference: 'r' },
    },
  ])('decodes $name', ({ headers, expected }) => {
    const receipt = readReceipt(response(headers))
    expect(receipt).toMatchObject(expected)
    expect(Object.keys(receipt ?? {}).sort()).toEqual([...Object.keys(expected), 'raw'].sort())
    expect(Object.isFrozen(receipt)).toBe(true)
    expect(Object.isFrozen(receipt?.raw)).toBe(true)
  })

  test.each([
    { name: 'no receipt header', headers: {} },
    {
      name: 'an unsuccessful MPP receipt',
      headers: { 'Payment-Receipt': base64url({ status: 'failed', reference: 'r' }) },
    },
    {
      name: 'a failed x402 settlement',
      headers: { 'PAYMENT-RESPONSE': base64({ success: false, transaction: hash }) },
    },
    { name: 'invalid base64', headers: { 'PAYMENT-RESPONSE': '!!!' } },
    { name: 'non-JSON content', headers: { 'PAYMENT-RESPONSE': base64('not json') } },
    { name: 'a JSON array', headers: { 'PAYMENT-RESPONSE': base64([1]) } },
    {
      name: 'invalid UTF-8',
      headers: { 'PAYMENT-RESPONSE': Buffer.from([0xff, 0xfe]).toString('base64') },
    },
    {
      name: 'an oversized header',
      headers: { 'PAYMENT-RESPONSE': base64({ success: true, pad: 'x'.repeat(9_000) }) },
    },
  ])('returns undefined for $name', ({ headers }) => {
    expect(readReceipt(response(headers))).toBeUndefined()
  })
})
