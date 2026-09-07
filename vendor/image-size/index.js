const pngSignature = Object.freeze([137, 80, 78, 71, 13, 10, 26, 10])

function matches(input, bytes) {
  return bytes.every((byte, index) => input[index] === byte)
}

function validateDimension(value) {
  if (value < 1) throw new TypeError('Image dimensions must be positive')
  return value
}

export function imageSize(input) {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError('Expected image data as Uint8Array')
  }

  if (input.length >= 24 && matches(input, pngSignature)) {
    const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
    return Object.freeze({
      width: validateDimension(view.getUint32(16)),
      height: validateDimension(view.getUint32(20)),
      type: 'png',
    })
  }

  const gifHeader = new TextDecoder('ascii').decode(input.subarray(0, 6))
  if (input.length >= 10 && (gifHeader === 'GIF87a' || gifHeader === 'GIF89a')) {
    return Object.freeze({
      width: validateDimension(input[6] | (input[7] << 8)),
      height: validateDimension(input[8] | (input[9] << 8)),
      type: 'gif',
    })
  }

  throw new TypeError('Unsupported image format')
}

export default imageSize
