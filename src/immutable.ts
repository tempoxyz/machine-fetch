/** Copies and freezes plain data while leaving opaque runtime values intact. */
export function immutableSnapshot<const value>(input: value): value {
  return snapshot(input, new WeakMap())
}

function snapshot<value>(input: value, seen: WeakMap<object, unknown>): value {
  if (!isPlainData(input)) return input
  const existing = seen.get(input)
  if (existing) return existing as value

  if (Array.isArray(input)) {
    const copy: unknown[] = []
    seen.set(input, copy)
    for (const item of input) copy.push(snapshot(item, seen))
    return Object.freeze(copy) as value
  }

  const copy = Object.create(Object.getPrototypeOf(input)) as Record<PropertyKey, unknown>
  seen.set(input, copy)
  const descriptors = Object.getOwnPropertyDescriptors(input) as Record<
    PropertyKey,
    PropertyDescriptor
  >
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key] as PropertyDescriptor
    if (descriptor.enumerable && 'value' in descriptor)
      Object.defineProperty(copy, key, {
        configurable: true,
        enumerable: true,
        value: snapshot(descriptor.value, seen),
        writable: true,
      })
  }
  return Object.freeze(copy) as value
}

function isPlainData(value: unknown): value is Record<PropertyKey, unknown> | readonly unknown[] {
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return true
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
