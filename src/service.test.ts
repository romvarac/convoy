/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { ticketKeys } from './keys'
import { register } from './service'

const NOW = Date.parse('2026-12-29T04:00:00Z')
function setup(branches: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'convoy-svc-'))
  for (const [name, branch] of Object.entries(branches)) {
    const path = join(root, 'code', name)
    mkdirSync(path, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: path, stdio: 'pipe', env: { ...process.env,
      GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'n@x', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'n@x', GIT_COMMITTER_DATE: '2026-12-29T03:00:00Z' } })
    git('init', '-q', '-b', branch)
    git('remote', 'add', 'origin', `git@gitlab.example.com:g/${name}.git`)
    git('commit', '-q', '--allow-empty', '-m', 'x')
  }
  const calls: string[] = []
  const get = async (path: string) => { calls.push(path); return [] }
  const config = { root: join(root, 'code'), host: 'gitlab.example.com', releaseBranch: 'master', keys: ticketKeys(['APP']), ticketUrl: 'https://jira.example.com/browse/' }
  const deps = { loadConfig: async () => config, records: join(root, 'records'), getFrom: () => get, now: () => NOW }
  const start = () => mountWorker({ default: (orca) => register(orca, deps) }, { host: mockHost() })
  return { calls, config, start }
}

test('lists tickets newest first without calling GitLab', async () => {
  const { calls, start } = setup({ a: 'feature/APP-1', b: 'feature/APP-1-y', c: 'master' })
  const answer = await (await start()).request('tickets.list')
  assert.deepEqual(answer, { problems: [], tickets: [{ key: 'APP-1', repoCount: 2, latestRepo: 'a', stalled: false, lastCommitAt: Date.parse('2026-12-29T03:00:00Z') }] })
  assert.deepEqual(calls, [])
})
test('answers one ticket from git and GitLab', async () => {
  const ticket = await (await setup({ a: 'feature/APP-1', b: 'master' }).start()).request('ticket.get', { key: 'APP-1' })
  assert.deepEqual(ticket.repos.map((r) => r.name), ['a'])
  assert.deepEqual(ticket.needs.map((n) => n.text), ['branch not pushed', 'no MR'])
})
test('a repo that cannot be read is reported, not hidden', async () => {
  const s = setup({ a: 'feature/APP-1' })
  mkdirSync(join(s.config.root, 'broken', '.git'), { recursive: true })
  const worker = await s.start()
  assert.match((await worker.request('ticket.get', { key: 'APP-1' })).problems[0], /^broken: /)
  assert.match((await worker.request('tickets.list')).problems[0], /^broken: /)
})
test('refuses a key that is not a ticket', async () => {
  await assert.rejects(() => setup({}).start().then((w) => w.request('ticket.get', { key: '../x' })), /not a ticket key/)
})
test('saved notes come back with the ticket', async () => {
  const worker = await setup({ a: 'feature/APP-1' }).start()
  const record = { mergeOrder: [], ignoreRepos: ['a'], notes: ['hello'], decisions: [] }
  await worker.request('record.save', { key: 'APP-1', record })
  const ticket = await worker.request('ticket.get', { key: 'APP-1' })
  assert.deepEqual(ticket.record, record)
  assert.equal(ticket.repos[0].ignored, true)
})
test('links the ticket page', async () => {
  const ticket = await (await setup({ a: 'feature/APP-1' }).start()).request('ticket.get', { key: 'APP-1' })
  assert.equal(ticket.url, 'https://jira.example.com/browse/APP-1')
})
test('fetches only the repos of the ticket that are not ignored, and names those that fail', async () => {
  const s = setup({ a: 'feature/APP-1', b: 'feature/APP-1', c: 'feature/APP-2' })
  // An address nothing answers, so that each repo it tries is reported.
  for (const name of ['a', 'b', 'c']) execFileSync('git', ['remote', 'set-url', 'origin', join(s.config.root, 'nowhere')], { cwd: join(s.config.root, name) })
  const worker = await s.start()
  await worker.request('record.save', { key: 'APP-1', record: { mergeOrder: [], ignoreRepos: ['b'], notes: [], decisions: [] } })
  const { problems } = await worker.request('ticket.fetch', { key: 'APP-1' })
  assert.deepEqual(problems.map((problem) => problem.split(':')[0]), ['a'])
})
test('shows changes only for branches of the ticket, in a repo it knows', async () => {
  const s = setup({ a: 'feature/APP-1', b: 'feature/APP-2' })
  execFileSync('git', ['update-ref', 'refs/remotes/origin/master', 'HEAD'], { cwd: join(s.config.root, 'a') })
  const worker = await s.start()
  assert.deepEqual(await worker.request('repo.changes', { key: 'APP-1', repo: 'a' }),
    { branches: [{ branch: 'feature/APP-1', files: [], fileCount: 0, added: 0, removed: 0 }] })
  await assert.rejects(() => worker.request('repo.changes', { key: 'APP-1', repo: '../x' }), /no repo/)
  await assert.rejects(() => worker.request('repo.diff', { key: 'APP-1', repo: 'b', branch: 'feature/APP-2', path: 'x' }), /not a branch of APP-1/)
})
