import { assert, test } from 'orca/testing'
import { isJiraAddress, parseComments, readJiraTickets } from './jira'

const issue = (key: string, name: string, category: string) =>
  ({ key, fields: { summary: 'Pay by card', status: { name, statusCategory: { key: category } } } })

test('reads the status of each ticket, and whether it is finished', async () => {
  const asked: string[][] = []
  const tickets = await readJiraTickets(async (keys) => {
    asked.push(keys)
    return [issue('APP-1', 'In Review', 'indeterminate'), issue('APP-2', 'Released', 'done'), issue('APP-3', 'To Do', 'new')]
  }, ['APP-1', 'APP-2', 'APP-3', 'APP-4'])
  assert.deepEqual(asked, [['APP-1', 'APP-2', 'APP-3', 'APP-4']])
  assert.deepEqual([...tickets], [
    ['APP-1', { title: 'Pay by card', status: { name: 'In Review', stage: 'started' } }],
    ['APP-2', { title: 'Pay by card', status: { name: 'Released', stage: 'done' } }],
    ['APP-3', { title: 'Pay by card', status: { name: 'To Do', stage: 'new' } }]
  ])
})
test('refuses an answer that is not a list of tickets', async () => {
  for (const answer of [{}, [null], [{ key: 'APP-1', fields: {} }], [{ key: 'APP-1', fields: { summary: 'x', status: { name: 'y' } } }]]) {
    await assert.rejects(readJiraTickets(async () => answer, ['APP-1']), /unexpected answer from Jira/)
  }
})
test('does not ask Jira about no tickets', async () => {
  assert.equal((await readJiraTickets(async () => { throw new Error('asked') }, [])).size, 0)
})
test('knows the address of a Jira Cloud ticket page', () => {
  assert.equal(isJiraAddress('https://example.atlassian.net/browse/'), true)
  assert.equal(isJiraAddress('https://tickets.example.com/browse/'), false)
  assert.equal(isJiraAddress(null), false)
})
const comment = (over: object = {}) => ({ id: '11', created: '2026-12-29T10:15:00.000+0700', author: { accountId: 'sam', displayName: 'Sam' }, body: { type: 'doc', content: [
  { type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'lee', text: '@Lee' } }, { type: 'text', text: ' can you' }, { type: 'hardBreak' }, { type: 'text', text: 'check?' }] },
  { type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'totals' }] }] }] }] }, ...over })
const answer = (comments: unknown[], total = comments.length) => ({ fields: { comment: { comments, total } } })
test('reads who wrote a comment, when, whom it tags and what it says', () => {
  assert.deepEqual(parseComments(answer([comment()])), [{ id: '11', at: Date.UTC(2026, 11, 29, 3, 15), author: 'Sam', authorId: 'sam', tagged: ['lee'], text: '@Lee can you check? totals' }])
  const long = { type: 'doc', content: [{ type: 'text', text: 'x'.repeat(500) }] }
  assert.equal(parseComments(answer([comment({ body: long })]))[0].text, `${'x'.repeat(159)}…`)
  assert.equal(parseComments(answer([comment({ author: null })]))[0].author, 'Someone')
})
test('refuses comments it cannot understand, and an answer without all of them', () => {
  for (const wrong of [null, {}, answer([null]), answer([comment({ id: '1; x' })]), answer([comment({ created: 'soon' })])]) {
    assert.throws(() => parseComments(wrong), /unexpected answer from Jira/)
  }
  assert.throws(() => parseComments(answer([comment()], 2)), /more comments than Jira gave/)
})
