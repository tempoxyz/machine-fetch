import { describe, expect, test } from 'vitest'
import { readReceipt } from './receipt.js'

const hash = `0x${'Ab'.repeat(32)}`

function base64(value: unknown): string {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64')
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

/** A successful x402 receipt padded to exactly `length` base64 characters. */
function sized(length: number): string {
  const empty = JSON.stringify({ success: true, pad: '' }).length
  return base64({ success: true, pad: 'x'.repeat((length / 4) * 3 - empty) })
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
      name: 'a base64url MPP receipt using both URL-safe characters',
      headers: { 'Payment-Receipt': base64url({ status: 'success', reference: 'pi_>>>???' }) },
      expected: { protocol: 'mpp', reference: 'pi_>>>???' },
    },
    {
      name: 'an MPP receipt with a non-string reference',
      headers: { 'Payment-Receipt': base64url({ status: 'success', reference: 5 }) },
      expected: { protocol: 'mpp' },
    },
    {
      name: 'a reference with text before a transaction hash',
      headers: { 'Payment-Receipt': base64url({ status: 'success', reference: `tx${hash}` }) },
      expected: { protocol: 'mpp', reference: `tx${hash}` },
    },
    {
      name: 'a reference with text after a transaction hash',
      headers: { 'Payment-Receipt': base64url({ status: 'success', reference: `${hash}00` }) },
      expected: { protocol: 'mpp', reference: `${hash}00` },
    },
    {
      name: 'an MPP receipt padded with vertical tabs',
      headers: {
        'Payment-Receipt': `${base64url({ status: 'success', reference: 'pi_123' })}`,
      },
      expected: { protocol: 'mpp', reference: 'pi_123' },
    },
    {
      name: 'an x402 receipt padded with no-break spaces',
      headers: {
        'PAYMENT-RESPONSE': ` ${base64({ success: true, transaction: hash })} `,
      },
      expected: { protocol: 'x402', reference: hash, transactionHash: hash },
    },
    {
      name: 'a header at the size limit',
      headers: { 'PAYMENT-RESPONSE': sized(8_192) },
      expected: { protocol: 'x402' },
    },
    {
      name: 'x402 when the MPP header holds a JSON array',
      headers: {
        'Payment-Receipt': base64url([{ status: 'success', reference: 'r' }]),
        'PAYMENT-RESPONSE': base64({ success: true, transaction: hash }),
      },
      expected: { protocol: 'x402', reference: hash, transactionHash: hash },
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
      name: 'invalid UTF-8 inside a JSON string',
      headers: {
        'PAYMENT-RESPONSE': Buffer.concat([
          Buffer.from('{"success":true,"transaction":"'),
          Buffer.from([0xff]),
          Buffer.from('"}'),
        ]).toString('base64'),
      },
    },
    { name: 'a header just over the size limit', headers: { 'PAYMENT-RESPONSE': sized(8_196) } },
    {
      name: 'an oversized header',
      headers: { 'PAYMENT-RESPONSE': base64({ success: true, pad: 'x'.repeat(9_000) }) },
    },
  ])('returns undefined for $name', ({ headers }) => {
    expect(readReceipt(response(headers))).toBeUndefined()
  })
})
