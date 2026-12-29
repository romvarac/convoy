import { assert, test } from 'orca/testing'
import { ticketKeys } from './keys'

const keys = ticketKeys(['APP', 'OPS', 'PP'])

test('finds the ticket key in a branch name', () => {
  assert.deepEqual(keys.findIn('feature/APP-179-checkout'), ['APP-179'])
})
test('does not match a longer ticket number', () => {
  assert.equal(keys.isIn('feature/APP-102-long', 'APP-10'), false)
  assert.equal(keys.isIn('feature/APP-10-x', 'APP-10'), true)
})
test('does not find a prefix inside a longer one', () => {
  assert.deepEqual(keys.findIn('APP-102'), ['APP-102'])
})
test('finds only the prefixes it was given', () => {
  assert.deepEqual(keys.findIn('UTF-8 and SHA-256'), [])
})
test('finds nothing when no prefix is set', () => {
  assert.deepEqual(ticketKeys([]).findIn('APP-1 -2'), [])
})
test('ignores case and lists each key once', () => {
  assert.deepEqual(keys.findIn('app-9 APP-9 OPS-3'), ['APP-9', 'OPS-3'])
})
test('rejects text that is not exactly one key', () => {
  assert.equal(keys.parse(' app-179 '), 'APP-179')
  assert.equal(keys.parse('../../APP-179'), null)
})
test('reads the name of a ticket from what follows its key', () => {
  assert.equal(keys.nameIn('feature/APP-179-checkout-page'), 'checkout page')
  assert.equal(keys.nameIn('OPS-3-APP-9_new__page/v2'), 'new page v2')
  assert.equal(keys.nameIn('feature/APP-179'), '')
})
