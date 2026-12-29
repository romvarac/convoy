/// <reference types="node" />
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { loadRecord, saveRecord } from './record'

const folder = () => mkdtempSync(join(tmpdir(), 'convoy-rec-'))
const RECORD = { mergeOrder: ['a'], ignoreRepos: ['b'] }
const EMPTY = { mergeOrder: [], ignoreRepos: [] }

test('returns what was saved', async () => {
  const dir = join(folder(), 'made', 'when', 'needed')
  await saveRecord(dir, 'APP-179', RECORD)
  assert.deepEqual(await loadRecord(dir, 'APP-179'), { record: RECORD, problem: null })
})
test('a ticket without a file has an empty record', async () => {
  assert.deepEqual(await loadRecord(folder(), 'APP-179'), { record: EMPTY, problem: null })
})
test('a hand-written file may leave fields out', async () => {
  const dir = folder()
  writeFileSync(join(dir, 'APP-179.json'), '{"mergeOrder":["only-this"]}')
  assert.deepEqual((await loadRecord(dir, 'APP-179')).record, { ...EMPTY, mergeOrder: ['only-this'] })
})
test('an invalid file is named, and saving does not overwrite it', async () => {
  const dir = folder()
  const file = join(dir, 'APP-179.json')
  writeFileSync(file, '{"mergeOrder": "not a list"}')
  assert.deepEqual(await loadRecord(dir, 'APP-179'), { record: EMPTY, problem: `${file}: "mergeOrder" has the wrong shape` })
  await assert.rejects(() => saveRecord(dir, 'APP-179', RECORD))
  assert.equal(readFileSync(file, 'utf8'), '{"mergeOrder": "not a list"}')
})
test('refuses to save a record with the wrong shape', async () => {
  await assert.rejects(() => saveRecord(folder(), 'APP-179', { ...RECORD, ignoreRepos: [1] } as never))
})
test('keeps what else is in the file, such as notes from an earlier version', async () => {
  const dir = folder()
  const file = join(dir, 'APP-179.json')
  writeFileSync(file, '{"mergeOrder":["old"],"notes":["ask about tax"]}')
  await saveRecord(dir, 'APP-179', RECORD)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mergeOrder: ['a'], ignoreRepos: ['b'], notes: ['ask about tax'] })
})
