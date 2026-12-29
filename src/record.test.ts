/// <reference types="node" />
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { loadRecord, saveRecord } from './record'

const folder = () => mkdtempSync(join(tmpdir(), 'convoy-rec-'))
const RECORD = { mergeOrder: ['a'], ignoreRepos: ['b'], notes: ['n'], decisions: [{ date: '2026-12-29', question: 'q?', answer: 'yes' }] }
const EMPTY = { mergeOrder: [], ignoreRepos: [], notes: [], decisions: [] }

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
  writeFileSync(join(dir, 'APP-179.json'), '{"notes":["only this"]}')
  assert.deepEqual((await loadRecord(dir, 'APP-179')).record, { ...EMPTY, notes: ['only this'] })
})
test('an invalid file is named, and saving does not overwrite it', async () => {
  const dir = folder()
  const file = join(dir, 'APP-179.json')
  writeFileSync(file, '{"notes": "not a list"}')
  assert.deepEqual(await loadRecord(dir, 'APP-179'), { record: EMPTY, problem: `${file}: "notes" has the wrong shape` })
  await assert.rejects(() => saveRecord(dir, 'APP-179', RECORD))
  assert.equal(readFileSync(file, 'utf8'), '{"notes": "not a list"}')
})
test('refuses to save a record with the wrong shape', async () => {
  await assert.rejects(() => saveRecord(folder(), 'APP-179', { ...RECORD, decisions: [{ date: 1 }] } as never))
})
