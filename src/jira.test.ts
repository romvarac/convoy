import { assert, test } from 'orca/testing'
import { isJiraAddress, readJiraTickets } from './jira'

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
