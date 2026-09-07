import { describe, expect, it } from 'vitest'
import { imageSize } from './index.js'

describe('imageSize', () => {
  it.each([
    {
      name: 'PNG',
      bytes: [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 5],
      expected: { width: 3, height: 5, type: 'png' },
    },
    {
      name: 'GIF',
      bytes: [...new TextEncoder().encode('GIF89a'), 3, 0, 5, 0],
      expected: { width: 3, height: 5, type: 'gif' },
    },
  ])('reads bounded $name dimensions', ({ bytes, expected }) => {
    const result = imageSize(Uint8Array.from(bytes))

    expect(result).toEqual(expected)
    expect(Object.isFrozen(result)).toBe(true)
  })

  it.each([
    ['ICNS', 'icns'],
    ['JXL', '\u0000\u0000\u0000\fJXL '],
    ['HEIF', '\u0000\u0000\u0000\u0018ftypheic'],
    ['truncated PNG', '\u0089PNG\r\n\u001a\n'],
  ])('rejects unsupported %s data', (_name, value) => {
    expect(() => imageSize(new TextEncoder().encode(value))).toThrow('Unsupported image format')
  })
})
