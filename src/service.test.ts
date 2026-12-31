/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { ToolError } from './exec'
import { BRANCH, branchOf, conflicting, DEV, git } from './git.fixture'
import { ticketKeys } from './keys'
import { register } from './service'

const NOW = Date.parse('2026-12-29T04:00:00Z')
function setup(branches: Record<string, string>, options: { workspaces?: string[]; jira?: (keys: string[]) => Promise<unknown>; assigned?: () => Promise<unknown>; now?: number } = {}) {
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
  const config = { root: join(root, 'code'), host: 'gitlab.example.com', releaseBranch: 'master', devBranches: new Map([['shared', 'feature/APP-1']]), keys: ticketKeys(['APP']), ticketUrl: options.jira ? 'https://example.atlassian.net/browse/' : 'https://jira.example.com/browse/', editor: 'no-such-editor' }
  const deps = { loadConfig: async () => config, records: join(root, 'records'), getFrom: () => get, searchJira: options.jira ?? (async () => { throw new Error('Jira was asked') }), assignedInJira: options.assigned ?? (async () => options.jira ? [] : Promise.reject(new Error('Jira was asked'))), jiraTags: { findTickets: async () => [], whoAmI: async () => 'me', readComments: async () => null }, now: () => options.now ?? NOW }
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'terminal:send'],
    results: {
      'workspace.list': { truncated: false, workspaces: [
        { id: 'far', kind: 'folder', name: 'far', path: join(root, 'code'), branch: null, hostId: 'ssh:x' },
        { id: 'other', kind: 'folder', name: 'other', path: join(root, 'co'), branch: null, hostId: 'local' },
        ...(options.workspaces ?? ['.', 'code']).map((folder) => ({ id: folder, kind: 'folder', name: folder, path: join(root, folder), branch: null, hostId: 'local' }))
      ] },
      'editor.open': { opened: true }, 'terminal.create': { terminalId: 't1' }, 'terminal.focus': { focused: true }
    }
  })
  const start = () => mountWorker({ default: (orca) => register(orca, deps) }, { host })
  return { root, calls, config, host, start }
}

test('lists tickets newest first without calling GitLab', async () => {
  const { calls, start } = setup({ a: 'feature/APP-1', b: 'feature/APP-1-y', c: 'master' })
  const answer = await (await start()).request('tickets.list')
  assert.deepEqual(answer, { problems: [], olderCount: 0, done: [], assigned: [], tickets: [{ key: 'APP-1', name: 'y', status: null, repoCount: 2, latestRepo: 'a', stalled: false, lastCommitAt: Date.parse('2026-12-29T03:00:00Z') }] })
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
test('a saved record comes back with the ticket', async () => {
  const worker = await setup({ a: 'feature/APP-1' }).start()
  const record = { mergeOrder: [], ignoreRepos: ['a'] }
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
  await worker.request('record.save', { key: 'APP-1', record: { mergeOrder: [], ignoreRepos: ['b'] } })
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
test('switches only to a branch of the ticket', async () => {
  const s = setup({ a: 'feature/APP-1' })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: join(s.config.root, 'a'), encoding: 'utf8' }).trim()
  git('branch', 'feature/APP-2')
  git('checkout', '-q', '-b', 'master')
  const worker = await s.start()
  await assert.rejects(() => worker.request('repo.switch', { key: 'APP-1', repo: 'a', branch: 'feature/APP-2' }), /not a branch of APP-1/)
  await worker.request('repo.switch', { key: 'APP-1', repo: 'a', branch: 'feature/APP-1' })
  assert.equal(git('branch', '--show-current'), 'feature/APP-1')
})
test('opens a file in the nearest workspace on this computer', async () => {
  const s = setup({ a: 'feature/APP-1' })
  writeFileSync(join(s.config.root, 'a', 'x.txt'), 'x')
  await (await s.start()).request('repo.openFile', { repo: 'a', path: 'x.txt' })
  assert.deepEqual(s.host.callsOf('editor.open'), [{ workspaceId: 'code', path: 'a/x.txt' }])
})
test('opens only files that are there, inside the repo', async () => {
  const s = setup({ a: 'feature/APP-1' })
  writeFileSync(join(s.config.root, 'secret'), 'x')
  const worker = await s.start()
  await assert.rejects(() => worker.request('repo.openFile', { repo: 'a', path: '../secret' }), /not in a/)
  await assert.rejects(() => worker.request('repo.openFile', { repo: 'a', path: 'gone.txt' }), /not in a/)
  assert.deepEqual(s.host.callsOf('editor.open'), [])
})
test('opens and shows a terminal in the repo folder, whatever its name', async () => {
  const name = "it's $(touch x)"
  const s = setup({ [name]: 'feature/APP-1' })
  await (await s.start()).request('repo.openTerminal', { repo: name })
  const quoted = `'${join(s.config.root, name).replace("it's", "it'\\''s")}'`
  assert.deepEqual(s.host.callsOf('terminal.create'), [{ workspaceId: 'code', title: name, command: `cd ${quoted}` }])
  assert.deepEqual(s.host.callsOf('terminal.focus'), [{ terminalId: 't1' }])
})
test('says which folder to open in Orca when no workspace holds the repo', async () => {
  const s = setup({ a: 'feature/APP-1' }, { workspaces: [] })
  const worker = await s.start()
  await assert.rejects(() => worker.request('repo.openTerminal', { repo: 'a' }), /Add .*code to Orca/)
})
for (const name of ['a\nb', 'a\u0003b', 'a\\', 'a\u009bb']) {
  test(`types no command for a repo folder named ${JSON.stringify(name)}`, async () => {
    const s = setup({ [name]: 'feature/APP-1' })
    const worker = await s.start()
    await assert.rejects(() => worker.request('repo.openTerminal', { repo: name }), /cannot be opened in a terminal/)
    assert.deepEqual(s.host.callsOf('terminal.create'), [])
  })
}
test('gets the latest and merges to dev only for the branches of the ticket', async () => {
  const worker = await setup({ a: 'feature/APP-1' }).start()
  await assert.rejects(() => worker.request('repo.getLatest', { key: 'APP-1', repo: 'a', branch: 'master' }), /not a branch of APP-1/)
  await assert.rejects(() => worker.request('repo.mergeToDev', { key: 'APP-1', repo: 'a', branch: 'master', dev: 'feature/APP-1-dev' }), /not a branch of APP-1/)
  for (const dev of ['master', 'feature/APP-2-dev', 'feature/APP-1']) {
    await assert.rejects(() => worker.request('repo.mergeToDev', { key: 'APP-1', repo: 'a', branch: 'feature/APP-1', dev }), /not a dev branch of a/)
  }
})
test('does not merge one dev branch into another', async () => {
  const s = setup({ a: 'feature/APP-1-dev' })
  execFileSync('git', ['update-ref', 'refs/remotes/origin/shop-dev', 'HEAD'], { cwd: join(s.config.root, 'a') })
  const worker = await s.start()
  await assert.rejects(() => worker.request('repo.mergeToDev', { key: 'APP-1', repo: 'a', branch: 'feature/APP-1-dev', dev: 'shop-dev' }), /is itself a dev branch/)
})
test('pushes and updates only a branch of the ticket, and no dev branch', async () => {
  const worker = await setup({ a: 'feature/APP-1', b: 'feature/APP-1-dev' }).start()
  await assert.rejects(() => worker.request('repo.push', { key: 'APP-1', repo: 'a', branch: 'master' }), /not a branch of APP-1/)
  await assert.rejects(() => worker.request('repo.push', { key: 'APP-1', repo: 'b', branch: 'feature/APP-1-dev' }), /is itself a dev branch/)
  await assert.rejects(() => worker.request('repo.getLatest', { key: 'APP-1', repo: 'b', branch: 'feature/APP-1-dev' }), /is itself a dev branch/)
})
test('lists only tickets with a commit in the last 6 weeks, and counts the older ones', async () => {
  const s = setup({ a: 'feature/APP-1', b: 'feature/APP-2', c: 'feature/APP-3', d: 'feature/APP-3' })
  const WEEK = 7 * 24 * 3_600_000
  const commitAt = (repo: string, at: number) => execFileSync('git', ['commit', '-q', '--amend', '--allow-empty', '-m', 'x'], { cwd: join(s.config.root, repo), stdio: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'n@x', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'n@x', GIT_COMMITTER_DATE: new Date(at).toISOString() } })
  commitAt('a', NOW - 6 * WEEK + 60_000)
  commitAt('b', NOW - 6 * WEEK - 60_000)
  // Old in one repo only, so the ticket is still in use and counts both.
  commitAt('c', NOW - 20 * WEEK)
  const { tickets, olderCount } = await (await s.start()).request('tickets.list')
  assert.deepEqual(tickets.map(({ key, repoCount }) => [key, repoCount]), [['APP-3', 2], ['APP-1', 1]])
  assert.equal(olderCount, 1)
})
test('does not push to a branch that is set as the dev branch of the repo', async () => {
  const worker = await setup({ shared: 'feature/APP-1' }).start()
  await assert.rejects(() => worker.request('repo.push', { key: 'APP-1', repo: 'shared', branch: 'feature/APP-1' }), /is itself a dev branch/)
})
test('names a ticket as most of its branches do', async () => {
  const s = setup({ a: 'feature/APP-1-odd', b: 'feature/APP-1-checkout-page', c: 'feature/APP-1-checkout-page', d: 'feature/APP-1', e: 'feature/APP-1-dev', f: 'feature/APP-2' })
  const { tickets } = await (await s.start()).request('tickets.list')
  assert.deepEqual(Object.fromEntries(tickets.map(({ key, name }) => [key, name])), { 'APP-1': 'checkout page', 'APP-2': '' })
})
test('asks GitLab for the pipeline of the dev branch that is offered first', async () => {
  const s = setup({ a: 'feature/APP-1', b: 'feature/APP-1' })
  execFileSync('git', ['update-ref', 'refs/remotes/origin/shop-dev', 'HEAD'], { cwd: join(s.config.root, 'a') })
  const ticket = await (await s.start()).request('ticket.get', { key: 'APP-1' })
  assert.deepEqual(s.calls.filter((path) => path.includes('/commits/')), ['projects/g%2Fa/repository/commits/shop-dev'])
  assert.deepEqual(ticket.repos.map(({ devMerge }) => devMerge?.pipeline?.status), ['unknown', undefined])
})
test('offers a conflict to be resolved, opens the editor on it, and cancels it', async () => {
  const s = setup({})
  const made = conflicting()
  git(made.path, ['fetch', '-q', 'origin'])
  mkdirSync(s.config.root, { recursive: true })
  const path = join(s.config.root, 'svc')
  renameSync(made.path, path)
  const opened = join(s.root, 'opened')
  s.config.editor = join(s.root, 'editor')
  writeFileSync(s.config.editor, `#!/bin/sh\nprintf %s "$1" > '${opened}'\n`)
  chmodSync(s.config.editor, 0o755)
  const worker = await s.start()
  const input = { key: 'APP-179', repo: 'svc', branch: BRANCH }
  const refused = await worker.request('repo.mergeToDev', { ...input, dev: DEV })
  assert.equal(refused.hasConflict, true)
  assert.match(refused.message, /^not merged: .* conflicts in mine\.txt/)
  await assert.rejects(() => worker.request('repo.resolve', { ...input, dev: 'master' }), /not a dev branch/)
  await worker.request('repo.resolve', { ...input, dev: DEV })
  assert.equal(readFileSync(opened, 'utf8'), path)
  const [repo] = (await worker.request('ticket.get', { key: 'APP-179' })).repos
  assert.deepEqual(repo.merge, { branch: BRANCH, into: DEV, from: BRANCH, left: ['mine.txt'], isCommitted: false })
  await assert.rejects(() => worker.request('repo.finishMerge', { ...input, into: BRANCH }), /not the merge that is under way/)
  await worker.request('repo.cancelMerge', { ...input, into: DEV })
  assert.equal(branchOf(path), BRANCH)
  assert.equal(existsSync(join(path, '.git', 'MERGE_HEAD')), false)
})
test('says so when the merge started but the editor did not open', async () => {
  const s = setup({})
  mkdirSync(s.config.root, { recursive: true })
  renameSync(conflicting().path, join(s.config.root, 'svc'))
  const { message } = await (await s.start()).request('repo.resolve', { key: 'APP-179', repo: 'svc', branch: BRANCH, dev: null })
  assert.equal(message, 'The merge has started, but no-such-editor was not found. Set "Editor command" for Convoy in Settings.')
})
const inJira = (key: string, name: string, category: string) => ({ key, fields: { summary: `Title of ${key}`, status: { name, statusCategory: { key: category } } } })
test('tells finished tickets apart, and names those whose branch does not', async () => {
  const s = setup({ a: 'feature/APP-1', b: 'feature/APP-2-cart', c: 'feature/APP-3', d: 'feature/APP-4' },
    { jira: async () => [inJira('APP-1', 'In Review', 'indeterminate'), inJira('APP-2', 'To Do', 'new'), inJira('APP-3', 'Live', 'done')] })
  const { tickets, done, assigned, problems } = await (await s.start()).request('tickets.list')
  assert.deepEqual(Object.fromEntries(tickets.map(({ key, name, status }) => [key, [name, status?.name]])),
    { 'APP-1': ['Title of APP-1', 'In Review'], 'APP-2': ['cart', 'To Do'], 'APP-4': ['', undefined] })
  assert.deepEqual([done.map(({ key }) => key), assigned, problems], [['APP-3'], [], []])
})
test('adds tickets assigned to the person that have no branch here', async () => {
  const s = setup({ a: 'feature/APP-1' }, { jira: async () => [inJira('APP-1', 'In Review', 'indeterminate')],
    assigned: async () => [inJira('APP-9', 'To Do', 'new'), inJira('APP-1', 'In Review', 'indeterminate'), inJira('OTHER-5', 'To Do', 'new')] })
  const { tickets, assigned } = await (await s.start()).request('tickets.list')
  assert.deepEqual(tickets.map(({ key }) => key), ['APP-1'])
  assert.deepEqual(assigned, [{ key: 'APP-9', name: 'Title of APP-9', status: { name: 'To Do', stage: 'new' }, url: 'https://example.atlassian.net/browse/APP-9' }])
})
test('does not say that a ticket has no branch when its branch is only too old to be listed', async () => {
  const s = setup({ a: 'feature/APP-1' }, { jira: async () => [], assigned: async () => [inJira('APP-1', 'To Do', 'new')], now: NOW + 50 * 24 * 3_600_000 })
  const { tickets, assigned, olderCount } = await (await s.start()).request('tickets.list')
  assert.deepEqual([tickets, assigned, olderCount], [[], [], 1])
})
test('lists every ticket when Jira cannot be read, and says why', async () => {
  const s = setup({ a: 'feature/APP-1' }, { jira: async () => { throw new Error('unauthorized') } })
  const { tickets, done, problems } = await (await s.start()).request('tickets.list')
  assert.deepEqual([tickets.map(({ key }) => key), done, problems], [['APP-1'], [], ['Jira: unauthorized. So tickets are not sorted by status, and finished ones are listed too']])
})
test('works without the Jira tool, which is optional', async () => {
  const s = setup({ a: 'feature/APP-1' }, { jira: async () => { throw new ToolError('acli was not found', 'ENOENT', '', new Error()) } })
  const { tickets, problems } = await (await s.start()).request('tickets.list')
  assert.deepEqual([tickets.length, problems], [1, []])
})
