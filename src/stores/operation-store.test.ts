import { expect, test } from 'vitest'
import { storedOperation as operation } from '../../test/fixtures/store.js'
import { OperationStoreError } from '../core/errors.js'
import * as OperationStore from '../modules/OperationStore.js'

test.each([
  { name: 'an operation', value: operation },
  {
    name: 'a completed operation with metadata',
    value: { ...operation, reference: 'tx', metadata: { order: 'A-1' }, completedAt: 1 },
  },
])('OperationStore round-trips $name for custom stores', ({ value }) => {
  expect(OperationStore.deserialize(OperationStore.serialize(value), value.id)).toStrictEqual(value)
})

test('OperationStore rejects a record for another ID and bounds metadata', () => {
  expect(() => OperationStore.deserialize(OperationStore.serialize(operation), 'other')).toThrow(
    new OperationStoreError('Invalid operation record'),
  )
  expect(OperationStore.maxMetadataBytes).toBe(4096)
})
