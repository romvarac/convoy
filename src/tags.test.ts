/// <reference types="node" />
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { ToolError } from './exec'
import { ticketKeys } from './keys'
import { register } from './service'

const START = Date.UTC(2026, 11, 29, 4)
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const BROWSE = 'https://example.atlassian.net/browse/'
type Said = { id: string; by: string; at: number; tags?: string[] }

/** A Jira that holds these comments by ticket; an Error is thrown for that ticket. */
function setup(said: Record<string, Said[] | Error>, ticketUrl: string | null = BROWSE) {
  const time = { now: START }
  const asked = { count: 0 }
  const records = mkdtempSync(join(tmpdir(), 'convoy-tags-'))
  const config = { root: records, host: 'gitlab.example.com', releaseBranch: 'master', devBranches: new Map<string, string>(), keys: ticketKeys(['APP']), ticketUrl, editor: 'code' }
  const jiraTags = {
    findTickets: async () => { asked.count++; return Object.keys(said).map((key) => ({ key, title: `title of ${key}` })) },
    whoAmI: async () => 'me',
    readComments: async (key: string) => {
      const comments = said[key]
      if (comments instanceof Error) throw comments
      return { fields: { comment: { comments: comments.map(({ id, by, at, tags = ['me'] }) => ({ id, created: new Date(at).toISOString(), author: { accountId: by, displayName: by },
        body: { type: 'doc', content: [...tags.map((tag) => ({ type: 'mention', attrs: { id: tag, text: `@${tag}` } })), { type: 'text', text: ` see ${id}` }] } })) } } }
    }
  }
  const start = async () => {
    const host = mockHost({ capabilities: ['workspace:read', 'notifications:show'], results: { 'notifications.show': { delivered: true } } })
    const worker = await mountWorker({ default: (orca) => register(orca, { loadConfig: async () => config, records, getFrom: () => async () => [], searchJira: async () => [], assignedInJira: async () => [], jiraTags, now: () => time.now }) }, { host })
    // Orca does not wait for a handler to finish, so neither does this.
    const wake = async () => { await worker.emit('workspace.changed', { context: null }); await new Promise((done) => setTimeout(done, 50)) }
    const tags = async (isFresh = false) => (await worker.request('tags.get', { isFresh })).tags.map(({ key, ids }) => [key, ...ids])
    return { worker, wake, tags, told: () => host.callsOf('notifications.show') }
  }
  return { time, asked, records, said, start, jiraTags }
}
const ago = (ms: number, id: string, by = 'sam', tags?: string[]): Said => ({ id, by, at: START - ms, tags })

test('lists the newest tag of each ticket, newest ticket first', async () => {
  const { worker } = await setup({ 'APP-1': [ago(3 * MINUTE, '1'), ago(2 * MINUTE, '2')], 'APP-2': [ago(MINUTE, '3', 'kim')] }).start()
  assert.deepEqual(await worker.request('tags.get', { isFresh: false }), { problems: [], tags: [
    { key: 'APP-2', title: 'title of APP-2', author: 'kim', at: START - MINUTE, text: '@me see 3', url: `${BROWSE}APP-2?focusedCommentId=3`, ids: ['3'] },
    { key: 'APP-1', title: 'title of APP-1', author: 'sam', at: START - 2 * MINUTE, text: '@me see 2', url: `${BROWSE}APP-1?focusedCommentId=2`, ids: ['2', '1'] }
  ] })
})
test('leaves out tags of others, by the person, answered since, or older than 14 days', async () => {
  const { tags } = await setup({ 'APP-1': [ago(MINUTE, '1', 'sam', ['kim'])], 'APP-2': [ago(MINUTE, '2', 'me')],
    'APP-3': [ago(3 * MINUTE, '3'), ago(2 * MINUTE, '4', 'me', []), ago(MINUTE, '5')], 'APP-4': [ago(15 * DAY, '6')] }).start()
  assert.deepEqual(await tags(), [['APP-3', '5']])
})
test('a tag that is done stays hidden after a restart, until there is a new one', async () => {
  const s = setup({ 'APP-1': [ago(MINUTE, '1')] })
  const first = await s.start()
  assert.deepEqual(await first.tags(), [['APP-1', '1']])
  await first.worker.request('tags.done', { ids: ['1'] })
  assert.deepEqual(await first.tags(), [])
  const second = await s.start()
  assert.deepEqual(await second.tags(), [])
  s.said['APP-1'] = [ago(MINUTE, '1'), ago(0, '2')]
  assert.deepEqual(await second.tags(true), [['APP-1', '2']])
})
test('tells of a new tag once, and not of those from before the first check', async () => {
  const s = setup({ 'APP-1': [ago(MINUTE, '1')] })
  const { wake, told } = await s.start()
  await wake()
  assert.deepEqual(told(), [])
  s.said['APP-1'] = [ago(MINUTE, '1'), ago(0, '2')]
  s.time.now += 5 * MINUTE
  await wake()
  assert.deepEqual(told(), [{ title: 'sam tagged you in APP-1', body: '@me see 2' }])
  s.time.now += 5 * MINUTE
  await wake()
  assert.equal(told().length, 1)
  // Nor again by a worker that Orca started anew.
  s.time.now += 5 * MINUTE
  const again = await s.start()
  await again.wake()
  assert.deepEqual(again.told(), [])
})
test('tells of many new tags in one notification', async () => {
  const s = setup({ 'APP-1': [] })
  const { wake, told } = await s.start()
  await wake()
  s.said['APP-1'] = ['1', '2'].map((id) => ago(0, id))
  s.said['APP-2'] = ['3', '4'].map((id) => ago(0, id))
  s.time.now += 5 * MINUTE
  await wake()
  assert.deepEqual(told(), [{ title: '4 new tags for you in Jira', body: 'APP-1, APP-2' }])
})
test('asks Jira at most every 5 minutes, also when Orca starts the worker anew', async () => {
  const s = setup({ 'APP-1': [] })
  const { wake, tags } = await s.start()
  await wake()
  await wake()
  await tags()
  assert.equal(s.asked.count, 1)
  await (await s.start()).wake()
  assert.equal(s.asked.count, 1)
  s.time.now += 5 * MINUTE
  await wake()
  assert.equal(s.asked.count, 2)
})
test('a ticket that cannot be read hides no other, and its tags are not told twice', async () => {
  const s = setup({ 'APP-1': [ago(MINUTE, '1')], 'APP-2': [ago(MINUTE, '2')] })
  const { worker, wake, told } = await s.start()
  await wake()
  await worker.request('tags.done', { ids: ['1'] })
  s.said['APP-1'] = new Error('timed out')
  const answer = await worker.request('tags.get', { isFresh: true })
  assert.deepEqual([answer.tags.map(({ key }) => key), answer.problems], [['APP-2'], ['APP-1: timed out']])
  s.said['APP-1'] = [ago(MINUTE, '1')]
  s.time.now += 5 * MINUTE
  await wake()
  assert.deepEqual(told(), [])
  assert.deepEqual((await worker.request('tags.get', { isFresh: false })).tags.map(({ key }) => key), ['APP-2'])
})
test('does not ask Jira without its address, and needs no acli', async () => {
  const s = setup({ 'APP-1': [ago(0, '1')] }, 'https://tickets.example.com/browse/')
  const { wake, tags } = await s.start()
  await wake()
  assert.deepEqual([await tags(), s.asked.count], [[], 0])
  const other = setup({})
  other.jiraTags.findTickets = async () => { throw new ToolError('acli was not found', 'ENOENT', '', new Error()) }
  assert.deepEqual(await (await other.start()).worker.request('tags.get', { isFresh: false }), { tags: [], problems: [] })
})
test('says when Jira cannot be read, and keeps a file it does not understand', async () => {
  const s = setup({})
  s.jiraTags.findTickets = async () => { throw new Error('not signed in') }
  assert.deepEqual((await (await s.start()).worker.request('tags.get', { isFresh: false })).problems, ['not signed in'])
  const file = join(s.records, 'jira-tags.json')
  writeFileSync(file, '{"told":1}')
  await assert.rejects(async () => (await s.start()).worker.request('tags.done', { ids: ['1'] }), /wrong shape/)
  assert.equal(readFileSync(file, 'utf8'), '{"told":1}')
})
test('keeps ids only, not what the comments say', async () => {
  const s = setup({ 'APP-1': [ago(0, '1')] })
  await (await s.start()).tags()
  assert.deepEqual(JSON.parse(readFileSync(join(s.records, 'jira-tags.json'), 'utf8')), { checkedAt: START, told: ['1'], done: [] })
})
