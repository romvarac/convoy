import { settings } from 'orca'
import { assert, mockHost, mount, test } from 'orca/testing'
import { EMPTY_RECORD, NOW, SAMPLE, SAMPLE_CHANGES, SAMPLE_TAG, sampleRepo } from './fixture'
import * as panel from './panel'
import type { AssignedTicket, TagsAnswer, TicketListItem, TicketRecord, TicketView } from './protocol'

const LIST: TicketListItem[] = [{ key: 'APP-179', name: '', status: null, repoCount: 10, lastCommitAt: NOW, latestRepo: 'web-app', stalled: false },
  { key: 'OPS-33', name: 'sales reports', status: null, repoCount: 1, lastCommitAt: 0, latestRepo: 'reports', stalled: true }]

const tick = () => new Promise((done) => setTimeout(done, 20))

/** The panel's timers, which a test sets off itself. Orca's test kit keeps the functions it finds first. */
const timers = new Map<unknown, () => void>()
globalThis.setInterval = ((run: () => void) => { const id = {}; timers.set(id, run); return id }) as unknown as typeof setInterval
globalThis.clearInterval = ((id: unknown) => { timers.delete(id) }) as typeof clearInterval
const halfMinute = (view: { settled(): Promise<void> }) => {
  timers.forEach((run) => run())
  return view.settled()
}

function start(options: { branch?: string; settings?: Record<string, string>; fetchProblems?: string[]; list?: { tickets?: typeof LIST; olderCount?: number; done?: typeof LIST; assigned?: AssignedTicket[] }; changesError?: string; actError?: string; failFor?: string; conflict?: boolean; hold?: Promise<void>; holdFetch?: Promise<void>; ticket?: (key: string) => TicketView | Promise<TicketView>; tags?: () => TagsAnswer } = {}) {
  const asked: string[] = []
  const saved: TicketRecord[] = []
  const fetched: string[] = []
  const tagsAsked: boolean[] = []
  const doneTags: string[] = []
  const changesAsked: string[] = []
  const acts: [string, object][] = []
  const act = (name: string, input: object) => {
    acts.push([name, input])
    if (options.actError) throw new Error(options.actError)
    return { done: true as const }
  }
  const context = options.branch ? { workspaceId: 'w', branch: options.branch, displayName: 'w', terminals: [] } : null
  const host = mockHost({
    settings: { reposFolder: '~/code', ticketPrefixes: 'APP, OPS', gitlabHost: 'gitlab.com', releaseBranch: 'main', ...options.settings },
    results: { 'workspace.readContext': context, 'shell.openExternal': { opened: true } },
    requests: {
      'tags.get': ({ isFresh }) => { tagsAsked.push(isFresh); return options.tags ? options.tags() : { tags: [], problems: [] } },
      'tags.done': ({ ids }) => { doneTags.push(...ids); return { done: true as const } },
      'tickets.list': () => ({ tickets: LIST, olderCount: 0, done: [], assigned: [], problems: [], ...options.list }),
      'ticket.get': ({ key }) => { asked.push(key); return options.ticket ? options.ticket(key) : { ...SAMPLE, key, record: saved.at(-1) ?? SAMPLE.record } },
      'ticket.fetch': async ({ key }) => { fetched.push(key); await options.holdFetch; return { problems: options.fetchProblems ?? [] } },
      'repo.changes': ({ repo }) => {
        changesAsked.push(repo)
        if (options.changesError) throw new Error(options.changesError)
        return { branches: [SAMPLE_CHANGES] }
      },
      'repo.diff': ({ path }) => ({ diff: `@@ diff of ${path}`, isCut: path.endsWith('service.go') }),
      'repo.switch': async (input) => { await options.hold; if (input.repo === options.failFor) throw new Error('not switched: a.go is in the way'); return act('switch', input) },
      'repo.pull': (input) => act('pull', input),
      'repo.getLatest': async (input) => { await options.hold; act('getLatest', input); if (options.conflict) return { message: 'not merged: main conflicts in a.go', hasConflict: true }; if (input.repo === options.failFor) throw new Error('not merged: main conflicts in a.go'); return { message: 'Merged 3 commits from main. Not pushed yet.' } },
      'repo.mergeToDev': (input) => { act('mergeToDev', input); if (options.conflict) return { message: 'not merged: conflicts in a.go', hasConflict: true }; return { message: 'Merged into feature/APP-179-dev and pushed.' } },
      'repo.push': (input) => { act('push', input); if (input.repo === options.failFor) throw new Error('not pushed: protected'); return { message: 'Pushed 2 commits.' } },
      'repo.resolve': (input) => { act('resolve', input); return { message: 'Opened' } },
      'repo.openEditor': (input) => act('openEditor', input),
      'repo.finishMerge': (input) => { act('finishMerge', input); return { message: 'Merged' } },
      'repo.cancelMerge': (input) => act('cancelMerge', input),
      'repo.openFile': (input) => act('openFile', input),
      'repo.openTerminal': (input) => act('openTerminal', input),
      'record.save': ({ record }) => { saved.push(record); return { saved: true as const } }
    }
  })
  return { host, tagsAsked, doneTags, asked, saved, fetched, changesAsked, acts, view: mount(panel, { host }) }
}

type View = Awaited<ReturnType<typeof mount>>
/** A ticket in the list. */
const itemOf = (key: string) => ({ type: 'ListItem', text: new RegExp(`^${key}\\b`) })
const MORE = { label: 'Actions for all repos' }
/** Opens the list of actions, and presses one. */
async function pressForAll(view: View, text: string): Promise<void> {
  await view.press(MORE)
  await view.press({ text })
}

test('lists tickets when the workspace has none, and opens one', async () => {
  const s = start({ branch: 'master' })
  const view = await s.view
  assert.ok(view.find(itemOf('OPS-33')))
  assert.deepEqual(s.asked, [])
  await view.press(itemOf('APP-179'))
  assert.deepEqual(s.asked, ['APP-179'])
  assert.ok(view.find({ text: 'Fix 1 item below' }))
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('opens the ticket of the focused workspace', async () => {
  const s = start({ branch: 'feature/APP-102-long' })
  const view = await s.view
  assert.deepEqual(s.asked, ['APP-102'])
  await view.unmount()
})
test('follows the workspace to another ticket but not on every workspace event', async () => {
  const s = start({ branch: 'feature/APP-102-long' })
  const view = await s.view
  const context = (branch: string) => ({ context: { workspaceId: 'w', branch, displayName: 'w', terminals: [] } })
  await view.press({ text: 'All tickets' })
  await view.emit('workspace.changed', context('feature/APP-102-long'))
  assert.ok(view.find(itemOf('OPS-33')), 'stays on the list the person chose')
  await view.emit('workspace.changed', context('feature/APP-179-x'))
  assert.deepEqual(s.asked, ['APP-102', 'APP-179'])
  await view.unmount()
})
test('opens the MR page of an item that needs the person', async () => {
  const s = start({ branch: 'feature/APP-179-x' })
  const view = await s.view
  await view.press({ text: 'Create MR' })
  assert.deepEqual(s.host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example.com/new-mr' }])
  await view.unmount()
})
test('has no boxes for notes and decisions', async () => {
  const view = await start({ branch: 'feature/APP-179-x' }).view
  assert.equal(view.find({ text: /^(Notes|Decisions)$/ }), null)
  assert.equal(view.find({ type: 'Input' }), null)
  await view.unmount()
})
test('sets the merge order, one repo per line', async () => {
  const s = start({ branch: 'feature/APP-179-x' })
  const view = await s.view
  await view.toggle({ label: 'Merge order and ignored repos' })
  await view.type({ label: 'Merge order' }, ' b \n\na', { replace: true })
  await view.press({ text: 'Save order' })
  assert.deepEqual(s.saved[0].mergeOrder, ['b', 'a'])
  await view.unmount()
})
test('ignores a repo', async () => {
  const s = start({ branch: 'feature/APP-179-x' })
  const view = await s.view
  await view.toggle({ label: 'Merge order and ignored repos' })
  await view.toggle({ label: 'Ignore billing-service' })
  assert.deepEqual(s.saved[0].ignoreRepos, ['billing-service'])
  await view.unmount()
})
test('shows why a ticket could not be read, and tries again', async () => {
  let isBroken = true
  const s = start({ branch: 'feature/APP-179-x', ticket: () => { if (isBroken) throw new Error('disk on fire'); return SAMPLE } })
  const view = await s.view
  assert.ok(view.find({ text: /disk on fire/ }))
  assert.ok(view.find({ label: 'Something went wrong' }))
  isBroken = false
  await view.press({ label: 'Refresh' })
  assert.ok(view.find({ text: 'Fix 1 item below' }))
  assert.equal(view.find({ text: /disk on fire/ }), null)
  await view.unmount()
})
test('a slow answer for a ticket the person left is dropped', async () => {
  let finishSlow = (_: TicketView) => {}
  const s = start({ ticket: (key) => key === 'APP-179' ? new Promise((done) => { finishSlow = done }) : { ...SAMPLE, key } })
  const view = await s.view
  // Not awaited: an act resolves only once every answer is in, and this one is held back.
  const acts = [view.press(itemOf('APP-179'))]
  await tick()
  acts.push(view.press({ text: 'All tickets' }))
  await tick()
  acts.push(view.press(itemOf('OPS-33')))
  await tick()
  finishSlow({ ...SAMPLE, next: 'stale answer' })
  await Promise.all(acts)
  assert.deepEqual(s.asked, ['APP-179', 'OPS-33'])
  assert.equal(view.find({ text: 'stale answer' }), null)
  assert.ok(view.find({ text: 'Fix 1 item below' }))
  await view.unmount()
})
test('asks for the missing settings calmly before anything is set', async () => {
  const s = start({ branch: 'feature/APP-179-x', settings: { reposFolder: '', ticketPrefixes: '' } })
  const view = await s.view
  assert.ok(view.find({ label: 'Set up Convoy' }))
  assert.ok(view.find({ text: 'Repos folder' }))
  assert.ok(view.find({ text: 'Ticket prefixes' }))
  assert.equal(view.find({ label: 'Something went wrong' }), null)
  assert.deepEqual(s.asked, [])
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('asks only for the setting that is still missing', async () => {
  const s = start({ settings: { ticketPrefixes: '' } })
  const view = await s.view
  assert.ok(view.find({ text: 'Ticket prefixes' }))
  assert.equal(view.find({ text: 'Repos folder' }), null)
  await view.unmount()
})
test('still asks after Refresh when nothing was set', async () => {
  const s = start({ settings: { ticketPrefixes: '' } })
  const view = await s.view
  await view.press({ label: 'Refresh' })
  assert.ok(view.find({ label: 'Set up Convoy' }))
  assert.equal(view.find({ label: 'Something went wrong' }), null)
  await view.unmount()
})
test('opens the ticket by itself once the settings are complete', async () => {
  const s = start({ branch: 'feature/APP-179-x', settings: { ticketPrefixes: '' } })
  const view = await s.view
  await settings.set('ticketPrefixes', 'APP')
  await view.settled()
  assert.equal(view.find({ label: 'Set up Convoy' }), null)
  assert.deepEqual([...new Set(s.asked)], ['APP-179'])
  await view.unmount()
})
test('fetches on press only, then reads the ticket again', async () => {
  const s = start({ branch: 'feature/APP-179-x' })
  const view = await s.view
  assert.deepEqual(s.fetched, [])
  await pressForAll(view, 'Fetch')
  assert.deepEqual(s.fetched, ['APP-179'])
  assert.deepEqual(s.asked, ['APP-179', 'APP-179'])
  await view.unmount()
})
test('names the repos that could not be fetched, until the next ticket', async () => {
  const s = start({ branch: 'feature/APP-179-x', fetchProblems: ['web-app: timed out'] })
  const view = await s.view
  await pressForAll(view, 'Fetch')
  assert.ok(view.find({ text: 'web-app: timed out' }))
  await view.press({ text: 'All tickets' })
  await view.press(itemOf('OPS-33'))
  assert.equal(view.find({ text: 'web-app: timed out' }), null)
  await view.unmount()
})
test('shows what waits on others', async () => {
  const view = await start({ branch: 'feature/APP-179-x' }).view
  assert.ok(view.find({ text: 'Waiting on others' }))
  assert.ok(view.find({ text: /waiting for review/ }))
  await view.unmount()
})
test('opens the ticket page', async () => {
  const s = start({ branch: 'feature/APP-179-x' })
  const view = await s.view
  await view.press({ text: 'Open ticket' })
  assert.deepEqual(s.host.callsOf('shell.openExternal'), [{ url: 'https://jira.example.com/browse/APP-179' }])
  await view.unmount()
})
test('has no ticket button when the address is not set', async () => {
  const view = await start({ branch: 'feature/APP-179-x', ticket: () => ({ ...SAMPLE, url: null }) }).view
  assert.equal(view.find({ text: 'Open ticket' }), null)
  await view.unmount()
})
test('reads the open ticket again when a setting changes, and stays on it', async () => {
  const s = start({ branch: 'feature/APP-179-x' })
  const view = await s.view
  await view.press({ text: 'All tickets' })
  await view.press(itemOf('OPS-33'))
  await settings.set('releaseBranch', 'develop')
  await view.settled()
  assert.deepEqual(s.asked, ['APP-179', 'OPS-33', 'OPS-33'])
  await view.unmount()
})
test('opens a repo to show its changed files, and closes it', async () => {
  const s = start({ branch: 'feature/APP-179-x' })
  const view = await s.view
  assert.deepEqual(s.changesAsked, [])
  await view.press({ text: 'web-app', type: 'Button' })
  assert.deepEqual(s.changesAsked, ['web-app'])
  assert.ok(view.find({ text: '3 files +208 −14' }))
  assert.ok(view.find({ label: 'internal/trip/cost.go' }))
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.press({ text: 'web-app', type: 'Button' })
  assert.equal(view.find({ label: 'internal/trip/cost.go' }), null)
  await view.unmount()
})
test('shows a file diff and goes back to the files', async () => {
  const view = await start({ branch: 'feature/APP-179-x' }).view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ label: 'internal/trip/service.go' })
  assert.equal(view.find({ type: 'CodeView' })?.props.code, '@@ diff of internal/trip/service.go')
  assert.ok(view.find({ text: /too long/ }))
  await view.press({ text: 'All files' })
  assert.equal(view.find({ type: 'CodeView' }), null)
  assert.ok(view.find({ label: 'internal/trip/cost.go' }))
  await view.unmount()
})
test('opens the MR of an open repo', async () => {
  const s = start({ branch: 'feature/APP-179-x', ticket: () => ({ ...SAMPLE, waiting: [] }) })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'Open !12' })
  assert.deepEqual(s.host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example.com/g/x/-/merge_requests/12' }])
  await view.unmount()
})
test('says why the changes could not be read, next to the repo', async () => {
  const view = await start({ branch: 'feature/APP-179-x', changesError: 'no origin/main' }).view
  await view.press({ text: 'web-app', type: 'Button' })
  assert.ok(view.find({ text: 'no origin/main' }))
  assert.equal(view.find({ label: 'Something went wrong' }), null)
  await view.unmount()
})
test('reads the changes of the open repo again on Refresh', async () => {
  const s = start({ branch: 'feature/APP-179-x' })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ label: 'Refresh' })
  assert.deepEqual(s.changesAsked, ['web-app', 'web-app'])
  await view.unmount()
})
const BRANCH = 'feature/APP-179-x'
const withSync = (sync: object, over: object = {}) => () => {
  const repo = sampleRepo('web-app', over)
  return { ...SAMPLE, waiting: [], needs: [], repos: [{ ...repo, branches: [{ ...repo.branches[0], sync } as typeof repo.branches[0]] }] }
}
test('switches a repo to the ticket branch, then reads the ticket again', async () => {
  const s = start({ branch: BRANCH })
  const view = await s.view
  await view.press({ text: 'Switch to ticket branch' })
  assert.deepEqual(s.acts, [['switch', { key: 'APP-179', repo: 'billing-service', branch: BRANCH }]])
  assert.deepEqual(s.asked, ['APP-179', 'APP-179'])
  await view.unmount()
})
test('offers no switch for a repo that is on its branch', async () => {
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [sampleRepo('web-app')] }) }).view
  await view.press({ text: 'web-app', type: 'Button' })
  assert.equal(view.find({ text: /^Switch to/ }), null)
  assert.equal(view.find({ text: 'Pull' }), null)
  await view.unmount()
})
test('pulls a checked-out branch that is behind', async () => {
  const s = start({ branch: BRANCH, ticket: withSync({ kind: 'counts', ahead: 0, behind: 11 }) })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'Pull' })
  assert.deepEqual(s.acts, [['pull', { key: 'APP-179', repo: 'web-app', branch: BRANCH }]])
  await view.unmount()
})
test('offers no pull with commits of its own or on another branch', async () => {
  for (const ticket of [withSync({ kind: 'counts', ahead: 1, behind: 11 }), withSync({ kind: 'fetch-needed' }, { currentBranch: 'master', checkout: 'other-branch' })]) {
    const view = await start({ branch: BRANCH, ticket }).view
    await view.press({ text: 'web-app', type: 'Button' })
    assert.equal(view.find({ text: 'Pull' }), null)
    await view.unmount()
  }
})
test('says why an action was refused, next to the repo', async () => {
  const s = start({ branch: BRANCH, actError: 'uncommitted files' })
  const view = await s.view
  await view.press({ text: 'Switch to ticket branch' })
  assert.ok(view.find({ text: 'uncommitted files' }))
  assert.deepEqual(s.asked, ['APP-179'])
  await view.unmount()
})
test('opens a terminal in the repo', async () => {
  const s = start({ branch: BRANCH })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'Terminal' })
  assert.deepEqual(s.acts, [['openTerminal', { repo: 'web-app' }]])
  assert.deepEqual(s.asked, ['APP-179'])
  await view.unmount()
})
test('opens a file only when its branch is checked out', async () => {
  const s = start({ branch: BRANCH })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ label: 'internal/trip/service.go' })
  await view.press({ text: 'Open file' })
  assert.deepEqual(s.acts, [['openFile', { repo: 'web-app', path: 'internal/trip/service.go' }]])
  await view.press({ text: 'billing-service', type: 'Button' })
  await view.press({ label: 'internal/trip/service.go' })
  assert.equal(view.find({ text: 'Open file' }), null)
  await view.unmount()
})
test('reads the ticket again after a switch even when the repo was closed meanwhile', async () => {
  let finish = () => {}
  const s = start({ branch: BRANCH, hold: new Promise<void>((done) => { finish = done }) })
  const view = await s.view
  await view.press({ text: 'billing-service', type: 'Button' })
  // Not awaited: an act resolves only once every answer is in, and this one is held back.
  const acts = [view.press({ text: 'Switch to ticket branch' })]
  await tick()
  acts.push(view.press({ text: 'billing-service', type: 'Button' }))
  await tick()
  finish()
  await Promise.all(acts)
  assert.deepEqual(s.asked, ['APP-179', 'APP-179'])
  await view.unmount()
})
test('colours what needs the person, what is broken, and added and removed lines', async () => {
  const needs = [{ ...SAMPLE.needs[0], text: 'CI failed', isBroken: true }, SAMPLE.needs[0]]
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, needs }) }).view
  const toneOf = (text: string, type: string) => view.find({ text, type })?.props.tone
  assert.equal(toneOf('CI failed', 'Text'), 'danger')
  assert.equal(toneOf('on APP-102-long', 'Text'), 'warning')
  assert.equal(toneOf('CI passed', 'Text'), 'success')
  await view.press({ text: 'web-app', type: 'Button' })
  assert.equal(toneOf('+88', 'Text'), 'success')
  assert.equal(toneOf('−14', 'Text'), 'danger')
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('names the branch of every repo, and marks the one that is checked out', async () => {
  const other = { ...sampleRepo('two'), branches: [{ ...sampleRepo('two').branches[0] }, { ...sampleRepo('two').branches[0], name: 'feature/APP-179-dev' }] }
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [...SAMPLE.repos, other] }) }).view
  const named = (text: string, type: string) => view.findAll({ text, type }).map((found) => found.props.tone)
  // The first is on another branch, in billing-service.
  assert.deepEqual(named('APP-179-x', 'Text'), [undefined, 'success', 'success'])
  // Beside the checked-out one in the third repo.
  assert.equal(named('APP-179-dev', 'Text').length, 1)
  await view.unmount()
})
test('shows one switch button for a repo on another branch, open or closed', async () => {
  const view = await start({ branch: BRANCH }).view
  assert.equal(view.findAll({ text: 'Switch to ticket branch' }).length, 1)
  await view.press({ text: 'billing-service', type: 'Button' })
  assert.equal(view.findAll({ text: 'Switch to ticket branch' }).length, 1)
  await view.unmount()
})
test('offers the other ticket branch of an open repo that is on one of them', async () => {
  const [first] = sampleRepo('two').branches
  const two = sampleRepo('two', { branches: [first, { ...first, name: 'feature/APP-179-dev', mrs: [] }] })
  const s = start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [two] }) })
  const view = await s.view
  assert.equal(view.find({ text: /^Switch to/ }), null)
  await view.press({ text: 'two', type: 'Button' })
  await view.press({ text: 'Switch to APP-179-dev' })
  assert.deepEqual(s.acts, [['switch', { key: 'APP-179', repo: 'two', branch: 'feature/APP-179-dev' }]])
  await view.unmount()
})
test('gets the latest for a checked-out branch, says what it did, and reads the ticket again', async () => {
  const s = start({ branch: BRANCH })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'Get latest' })
  assert.deepEqual(s.acts, [['getLatest', { key: 'APP-179', repo: 'web-app', branch: BRANCH }]])
  assert.ok(view.find({ text: 'Merged 3 commits from main. Not pushed yet.' }))
  assert.equal(s.asked.length, 2)
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'billing-service', type: 'Button' })
  assert.equal(view.find({ text: 'Merged 3 commits from main. Not pushed yet.' }), null)
  assert.equal(view.find({ text: 'Get latest' }), null)
  await view.unmount()
})
const DEV = 'feature/APP-179-dev'
const withDev = () => ({ ...SAMPLE, repos: [sampleRepo('web-app', { currentBranch: 'master', checkout: 'other-branch', devMerge: { branch: BRANCH, missing: 3, pipeline: { status: 'failed', mrUrl: 'https://gitlab.example.com/g/x/-/merge_requests/9' }, targets: [{ name: DEV, lastCommitAt: NOW - 2 * 3_600_000 }, { name: 'feature/OPS-3-dev', lastCommitAt: 0 }] } })] })
test('merges to dev only after a second press', async () => {
  const s = start({ branch: BRANCH, ticket: withDev })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'Merge to APP-179-dev' })
  assert.deepEqual(s.acts, [])
  assert.ok(view.find({ label: 'Push to APP-179-dev?' }))
  await view.press({ text: 'Merge and push' })
  assert.deepEqual(s.acts, [['mergeToDev', { key: 'APP-179', repo: 'web-app', branch: BRANCH, dev: DEV }]])
  assert.ok(view.find({ text: 'Merged into feature/APP-179-dev and pushed.' }))
  assert.equal(view.find({ text: 'Merge and push' }), null)
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('forgets a merge to dev that was cancelled or whose repo was closed', async () => {
  const s = start({ branch: BRANCH, ticket: withDev })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'Merge to APP-179-dev' })
  await view.press({ text: 'Cancel' })
  assert.equal(view.find({ text: 'Merge and push' }), null)
  await view.press({ text: 'Merge to APP-179-dev' })
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'web-app', type: 'Button' })
  assert.equal(view.find({ text: 'Merge and push' }), null)
  assert.deepEqual(s.acts, [])
  await view.unmount()
})
test('says why a merge to dev was refused, and offers it again', async () => {
  const view = await start({ branch: BRANCH, ticket: withDev, actError: 'not merged: conflicts in a.go' }).view
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'Merge to APP-179-dev' })
  await view.press({ text: 'Merge and push' })
  assert.ok(view.find({ text: 'not merged: conflicts in a.go' }))
  assert.ok(view.find({ text: 'Merge to APP-179-dev' }))
  await view.unmount()
})
test('offers the dev branch in use first, and the others after one more press', async () => {
  const s = start({ branch: BRANCH, ticket: withDev })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  assert.equal(view.find({ text: 'Merge to OPS-3-dev' }), null)
  await view.press({ text: 'Other dev branches' })
  await view.press({ text: 'Merge to OPS-3-dev' })
  assert.ok(view.find({ label: 'Push to OPS-3-dev?' }))
  await view.press({ text: 'Merge and push' })
  assert.deepEqual(s.acts, [['mergeToDev', { key: 'APP-179', repo: 'web-app', branch: BRANCH, dev: 'feature/OPS-3-dev' }]])
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'web-app', type: 'Button' })
  assert.equal(view.find({ text: 'Merge to OPS-3-dev' }), null)
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('has no button for other dev branches when there is only one', async () => {
  const [web] = withDev().repos
  const one = { ...web, devMerge: { branch: BRANCH, missing: 3, pipeline: { status: 'failed', mrUrl: 'https://gitlab.example.com/g/x/-/merge_requests/9' }, targets: [{ name: DEV, lastCommitAt: NOW }] } }
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [one] }) }).view
  await view.press({ text: 'web-app', type: 'Button' })
  assert.ok(view.find({ text: 'Merge to APP-179-dev' }))
  assert.equal(view.find({ text: 'Other dev branches' }), null)
  await view.unmount()
})
test('pushes a branch that has commits GitLab lacks, or is new there', async () => {
  for (const [sync, text] of [[{ kind: 'counts', ahead: 2, behind: 0 }, 'Push 2 commits'], [{ kind: 'not-pushed' }, 'Push']] as const) {
    const s = start({ branch: BRANCH, ticket: withSync(sync) })
    const view = await s.view
    await view.press({ text: 'web-app', type: 'Button' })
    await view.press({ text, type: 'Button' })
    assert.deepEqual(s.acts, [['push', { key: 'APP-179', repo: 'web-app', branch: BRANCH }]])
    assert.ok(view.find({ text: 'Pushed 2 commits.' }))
    await view.unmount()
  }
})
test('says why there is nothing to press when a branch cannot be pushed', async () => {
  const cases = [[{ kind: 'counts', ahead: 0, behind: 0 }, 'Nothing to push'], [{ kind: 'counts', ahead: 0, behind: 3 }, 'Nothing to push'],
    [{ kind: 'counts', ahead: 2, behind: 1 }, 'Push: GitLab has other commits'], [{ kind: 'fetch-needed' }, 'Push: fetch first']] as const
  for (const [sync, text] of cases) {
    const view = await start({ branch: BRANCH, ticket: withSync(sync) }).view
    await view.press({ text: 'web-app', type: 'Button' })
    assert.equal(view.find({ text, type: 'Button' })?.props.disabled, true)
    assert.equal(view.findAll({ text: /^(push(?! all)|nothing to push)/i, type: 'Button' }).length, 1)
    await view.unmount()
  }
})
test('has no push button once the work is merged', async () => {
  const view = await start({ branch: BRANCH, ticket: withSync({ kind: 'counts', ahead: 2, behind: 0 }, { stage: 'merged' }) }).view
  await view.press({ text: 'web-app', type: 'Button' })
  assert.equal(view.find({ text: /^(push(?! all)|nothing to push)/i, type: 'Button' }), null)
  await view.unmount()
})
test('shows on the card whether dev has the work', async () => {
  const view = await start({ branch: BRANCH, ticket: withDev }).view
  assert.ok(view.find({ text: '3 commits not in APP-179-dev', type: 'Text' }))
  await view.unmount()
})
test('says how many older tickets the list leaves out', async () => {
  const view = await start({ branch: 'master', list: { olderCount: 4 } }).view
  assert.ok(view.find({ text: '4 older tickets, with no commit in 6 weeks, are not shown.' }))
  await view.unmount()
  const none = await start({ branch: 'master' }).view
  assert.equal(none.find({ text: /older ticket/ }), null)
  await none.unmount()
})
test('tells tickets that are all old from having none', async () => {
  const view = await start({ branch: 'master', list: { tickets: [], olderCount: 1 } }).view
  assert.ok(view.find({ label: 'No recent tickets' }) ?? view.find({ text: /No recent tickets/ }))
  assert.equal(view.find({ text: /No local branch name/ }), null)
  await view.unmount()
})
const three = () => ({ ...SAMPLE, repos: [sampleRepo('one'), sampleRepo('two'), sampleRepo('three', { currentBranch: 'main', checkout: 'other-branch' }),
  sampleRepo('hidden', { ignored: true }), sampleRepo('done', { stage: 'merged' }),
  sampleRepo('dev', { branches: [{ ...sampleRepo('dev').branches[0], isDev: true }] })] })
test('gets the latest in every repo on its ticket branch after a second press, and says how each went', async () => {
  const s = start({ branch: BRANCH, ticket: three, failFor: 'two' })
  const view = await s.view
  await pressForAll(view, 'Get latest for all')
  assert.deepEqual(s.acts, [])
  assert.ok(view.find({ label: 'Get latest in 2 repos?' }))
  assert.ok(view.find({ text: 'one' }))
  assert.ok(view.find({ text: 'two' }))
  assert.ok(view.find({ text: 'Left out, as they are not on a ticket branch: three, dev' }))
  await view.press({ text: 'Update 2 repos' })
  assert.deepEqual(s.acts, [['getLatest', { key: 'APP-179', repo: 'one', branch: BRANCH }], ['getLatest', { key: 'APP-179', repo: 'two', branch: BRANCH }]])
  assert.ok(view.find({ label: '1 of 2 repos have the latest' }))
  assert.ok(view.find({ text: 'one: Merged 3 commits from main. Not pushed yet.' }))
  assert.ok(view.find({ text: 'two: not merged: main conflicts in a.go' }))
  assert.equal(s.asked.length, 2)
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.press({ text: 'Close' })
  assert.equal(view.find({ text: /^one: / }), null)
  await view.unmount()
})
test('cancels getting the latest for all, and has nothing to press when no repo is on its branch', async () => {
  const s = start({ branch: BRANCH, ticket: three })
  const view = await s.view
  await pressForAll(view, 'Get latest for all')
  await view.press({ text: 'Cancel' })
  assert.equal(view.find({ text: 'Update 2 repos' }), null)
  assert.deepEqual(s.acts, [])
  await view.unmount()
  const none = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [three().repos[2]] }) }).view
  await none.press(MORE)
  assert.equal(none.find({ text: 'Get latest for all' })?.props.disabled, true)
  await none.unmount()
})
test('shows which repo is being updated, and lets no other action start', async () => {
  let release = () => {}
  const s = start({ branch: BRANCH, ticket: three, hold: new Promise<void>((done) => { release = done }) })
  const view = await s.view
  await pressForAll(view, 'Get latest for all')
  const pressed = view.press({ text: 'Update 2 repos' })
  await tick()
  assert.ok(view.find({ label: 'Updating 1 of 2: one' }))
  assert.equal(view.find(MORE)?.props.disabled, true)
  release()
  await pressed
  assert.equal(s.acts.length, 2)
  await view.unmount()
})
test('shows how the dev pipeline went, and opens the MR of the dev branch', async () => {
  const s = start({ branch: BRANCH, ticket: withDev })
  const view = await s.view
  assert.equal(view.find({ text: 'dev CI failed', type: 'Text' })?.props.tone, 'danger')
  await view.press({ text: 'web-app', type: 'Button' })
  await view.press({ text: 'Open MR dev' })
  assert.deepEqual(s.host.callsOf('shell.openExternal'), [{ url: 'https://gitlab.example.com/g/x/-/merge_requests/9' }])
  await view.unmount()
})
const withPushes = () => {
  const of = (name: string, sync: object, over: object = {}) => {
    const repo = sampleRepo(name, over)
    return { ...repo, branches: [{ ...repo.branches[0], sync, ...('isDev' in over ? { isDev: true } : {}) } as typeof repo.branches[0]] }
  }
  const ahead = { kind: 'counts', ahead: 2, behind: 0 }
  return { ...SAMPLE, repos: [of('one', ahead), of('two', { kind: 'not-pushed' }), of('level', { kind: 'counts', ahead: 0, behind: 0 }),
    of('apart', { kind: 'counts', ahead: 1, behind: 1 }), of('hidden', ahead, { ignored: true }), of('done', ahead, { stage: 'merged' }), of('dev', ahead, { isDev: true })] }
}
test('pushes every ticket branch with something to push after a second press, and says how each went', async () => {
  const s = start({ branch: BRANCH, ticket: withPushes, failFor: 'two' })
  const view = await s.view
  await pressForAll(view, 'Push all')
  assert.deepEqual(s.acts, [])
  assert.ok(view.find({ label: 'Push 2 repos?' }))
  assert.ok(view.find({ text: 'one: 2 commits' }))
  assert.ok(view.find({ text: 'two: new branch' }))
  assert.ok(view.find({ text: 'Left out, as GitLab has other commits: apart' }))
  await view.press({ text: 'Push 2 repos' })
  assert.deepEqual(s.acts, [['push', { key: 'APP-179', repo: 'one', branch: BRANCH }], ['push', { key: 'APP-179', repo: 'two', branch: BRANCH }]])
  assert.ok(view.find({ label: '1 of 2 repos pushed' }))
  assert.ok(view.find({ text: 'two: not pushed: protected' }))
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('has nothing to press for all when nothing is left to push', async () => {
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [sampleRepo('one')] }) }).view
  await view.press(MORE)
  assert.equal(view.find({ text: 'Push all' })?.props.disabled, true)
  await view.unmount()
})
test('offers to resolve a conflict in the editor, for dev and for the latest', async () => {
  const s = start({ branch: BRANCH, ticket: withDev, conflict: true })
  const view = await s.view
  await view.press({ text: 'web-app', type: 'Button' })
  assert.equal(view.find({ text: 'Resolve in editor' }), null)
  await view.press({ text: 'Merge to APP-179-dev' })
  await view.press({ text: 'Merge and push' })
  assert.ok(view.find({ text: 'not merged: conflicts in a.go' }))
  await view.press({ text: 'Resolve in editor' })
  assert.deepEqual(s.acts.at(-1), ['resolve', { key: 'APP-179', repo: 'web-app', branch: BRANCH, dev: DEV }])
  await view.unmount()
  const latest = start({ branch: BRANCH, conflict: true, ticket: () => ({ ...SAMPLE, repos: [sampleRepo('one')] }) })
  const other = await latest.view
  await other.press({ text: 'one', type: 'Button' })
  await other.press({ text: 'Get latest' })
  await other.press({ text: 'Resolve in editor' })
  assert.deepEqual(latest.acts.at(-1), ['resolve', { key: 'APP-179', repo: 'one', branch: BRANCH, dev: null }])
  await other.unmount()
})
test('getting the latest for all counts a conflict as not done', async () => {
  const view = await start({ branch: BRANCH, conflict: true, ticket: () => ({ ...SAMPLE, repos: [sampleRepo('one')] }) }).view
  await pressForAll(view, 'Get latest for all')
  await view.press({ text: 'Update 1 repo' })
  assert.ok(view.find({ label: '0 of 1 repo have the latest' }))
  await view.unmount()
})
const merging = (over: object = {}) => () => ({ ...SAMPLE, repos: [sampleRepo('web-app', { currentBranch: DEV, checkout: 'other-branch',
  merge: { branch: BRANCH, into: DEV, from: BRANCH, left: ['a.go'], isCommitted: false, ...over } })] })
test('shows a merge under way, and pushes or cancels it only after a second press', async () => {
  const s = start({ branch: BRANCH, ticket: merging() })
  const view = await s.view
  assert.ok(view.find({ label: 'Merging APP-179-x into APP-179-dev' }))
  assert.ok(view.find({ text: 'a.go' }))
  assert.equal(view.find({ text: 'Switch to ticket branch' }), null)
  await view.press({ text: 'Open editor' })
  await view.press({ text: 'Finish and push' })
  await view.press({ text: 'Back' })
  await view.press({ text: 'Cancel merge' })
  assert.deepEqual(s.acts, [['openEditor', { repo: 'web-app' }]])
  await view.press({ text: 'Drop the merge' })
  const input = { key: 'APP-179', repo: 'web-app', branch: BRANCH, into: DEV }
  assert.deepEqual(s.acts.at(-1), ['cancelMerge', input])
  await view.press({ text: 'Finish and push' })
  await view.press({ text: 'Push to APP-179-dev' })
  assert.deepEqual(s.acts.at(-1), ['finishMerge', input])
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('a merge of the latest finishes at once, as nothing is pushed', async () => {
  const s = start({ branch: BRANCH, ticket: merging({ into: BRANCH, from: 'main' }) })
  const view = await s.view
  await view.press({ text: 'Finish merge' })
  assert.deepEqual(s.acts, [['finishMerge', { key: 'APP-179', repo: 'web-app', branch: BRANCH, into: BRANCH }]])
  await view.unmount()
})
test('a merge committed in the editor can be pushed or cancelled', async () => {
  const view = await start({ branch: BRANCH, ticket: merging({ left: [], isCommitted: true }) }).view
  assert.ok(view.find({ text: 'Cancel merge' }))
  assert.ok(view.find({ text: 'Finish and push' }))
  assert.ok(view.find({ text: 'Switch to ticket branch' }))
  await view.unmount()
})
test('borders a repo in the colour of what is most urgent in it', async () => {
  const [branch] = sampleRepo('x').branches
  const failing = sampleRepo('failing', { branches: [{ ...branch, mrs: [{ ...branch.mrs[0], ci: 'failed' }] }] })
  const running = sampleRepo('running', { branches: [{ ...branch, mrs: [{ ...branch.mrs[0], ci: 'running' }] }] })
  const repos = [failing, running, sampleRepo('fine'), sampleRepo('done', { stage: 'merged' }), { ...failing, name: 'hidden', ignored: true }]
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, needs: [], waiting: [], repos }) }).view
  await view.press({ text: 'Merged (1)' })
  await view.press({ text: 'Ignored (1)' })
  // Finders give only the innermost box, which is a label inside the card.
  const cardsIn = (node: ReturnType<typeof view.tree>): unknown[] => typeof node === 'string' || node === null ? []
    : [...(node.props?.background === 'card' ? [node.props.border] : []), ...(node.children ?? []).flatMap(cardsIn)]
  assert.deepEqual(cardsIn(view.tree()).slice(-5), ['danger', 'warning', true, 'success', true])
  await view.unmount()
})
test('points to the editor while conflicts are left, and to finishing after that', async () => {
  const brightOf = async (left: string[]) => {
    const view = await start({ branch: BRANCH, ticket: merging({ left }) }).view
    const variants = ['Open editor', 'Finish and push'].map((text) => view.find({ text, type: 'Button' })?.props.variant)
    await view.unmount()
    return variants
  }
  assert.deepEqual(await brightOf(['a.go']), ['solid', 'outline'])
  assert.deepEqual(await brightOf([]), ['outline', 'solid'])
})
test('shows the Jira status of a ticket in place of the guess that it stalled', async () => {
  const [, old] = LIST
  const tickets = [{ ...old, status: { name: 'Code Review', stage: 'started' as const } }, { ...old, key: 'OPS-34', status: { name: 'Planned', stage: 'new' as const } }]
  const view = await start({ branch: 'master', list: { tickets } }).view
  assert.equal(view.find({ text: 'Code Review', type: 'Text' })?.props.tone, 'accent')
  assert.ok(view.find({ text: 'Planned', type: 'Text' }))
  assert.equal(view.find({ text: 'stalled' }), null)
  await view.unmount()
})
const statusOf = (name: string, stage: 'new' | 'started' | 'done') => ({ name, stage })
test('sorts tickets into groups by their Jira status', async () => {
  const [item] = LIST
  const tickets = [{ ...item, key: 'APP-1', status: statusOf('Ready to Test', 'started') }, { ...item, key: 'APP-2', status: statusOf('In Progress', 'started') },
    { ...item, key: 'APP-3', status: null }, { ...item, key: 'APP-4', status: statusOf('To Do', 'new') }, { ...item, key: 'APP-5', status: statusOf('In Review', 'started') }]
  const assigned = [{ key: 'APP-9', name: 'export report', status: statusOf('Todo', 'new'), url: 'https://example.atlassian.net/browse/APP-9' }]
  const s = start({ branch: 'master', list: { tickets, assigned } })
  const view = await s.view
  const groups = view.findAll({ type: 'List' }).map((list) => [list.props.label, view.findAll({ type: 'ListItem' }).filter(({ path }) => path.startsWith(list.path)).map(({ text }) => text.split(' ')[0])])
  assert.deepEqual(groups, [['To do', ['APP-4', 'APP-9']], ['In progress', ['APP-1', 'APP-2']], ['In review', ['APP-5']], ['No status', ['APP-3']]])
  await view.press(itemOf('APP-9'))
  assert.deepEqual([s.host.callsOf('shell.openExternal'), s.asked], [[{ url: 'https://example.atlassian.net/browse/APP-9' }], []])
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('keeps finished tickets folded, and opens one from there', async () => {
  const done = [{ ...LIST[0], key: 'APP-5', status: statusOf('Live', 'done') }]
  const s = start({ branch: 'master', list: { tickets: [], done } })
  const view = await s.view
  assert.equal(view.find(itemOf('APP-5')), null)
  await view.press({ text: 'Done (1)' })
  await view.press(itemOf('APP-5'))
  assert.deepEqual(s.asked, ['APP-5'])
  await view.unmount()
})
test('shows one plain list when no status is known', async () => {
  const view = await start({ branch: 'master' }).view
  assert.deepEqual(view.findAll({ type: 'List' }).map(({ props }) => props.label), ['Tickets'])
  assert.equal(view.find({ text: 'No status' }), null)
  await view.unmount()
})
const mixed = () => {
  const away = { currentBranch: 'main', checkout: 'other-branch' as const }
  const [branch] = sampleRepo('x').branches
  return { ...SAMPLE, repos: [sampleRepo('here'), sampleRepo('one', away), sampleRepo('two', away), sampleRepo('edited', { ...away, dirty: true }),
    sampleRepo('several', { ...away, branches: [branch, { ...branch, name: 'feature/APP-179-y' }] }),
    sampleRepo('with-dev', { ...away, branches: [branch, { ...branch, name: DEV, isDev: true }] }),
    sampleRepo('done', { ...away, stage: 'merged' }), sampleRepo('hidden', { ...away, ignored: true })] }
}
test('switches every repo to the ticket after a second press, and says how each went', async () => {
  const s = start({ branch: BRANCH, ticket: mixed, failFor: 'two' })
  const view = await s.view
  await pressForAll(view, 'Switch all')
  assert.deepEqual(s.acts, [])
  assert.ok(view.find({ label: 'Switch 3 repos to this ticket?' }))
  assert.ok(view.find({ text: 'Left out, as they have uncommitted files or several ticket branches: edited, several' }))
  await view.press({ text: 'Switch 3 repos' })
  assert.deepEqual(s.acts, [['switch', { key: 'APP-179', repo: 'one', branch: BRANCH }], ['switch', { key: 'APP-179', repo: 'with-dev', branch: BRANCH }]])
  assert.ok(view.find({ label: '2 of 3 repos on this ticket' }))
  assert.ok(view.find({ text: 'one: On APP-179-x' }))
  assert.ok(view.find({ text: 'two: not switched: a.go is in the way' }))
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('has no repos to switch when all are on the ticket', async () => {
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [sampleRepo('one')] }) }).view
  await view.press(MORE)
  assert.equal(view.find({ text: 'Switch all' })?.props.disabled, true)
  await view.unmount()
})
const withCi = (ci: string) => {
  const [branch] = sampleRepo('x').branches
  return { ...SAMPLE, repos: [sampleRepo('one', { branches: [{ ...branch, mrs: [{ ...branch.mrs[0], ci }] }] })] }
}
test('reads a ticket again by itself while its CI runs, and stops once it is done', async () => {
  let ci = 'running'
  const s = start({ branch: BRANCH, ticket: () => withCi(ci) })
  const view = await s.view
  assert.ok(view.find({ text: /Refreshes by itself while CI runs/ }))
  assert.equal(s.asked.length, 1)
  await halfMinute(view)
  assert.equal(s.asked.length, 2)
  ci = 'success'
  await halfMinute(view)
  assert.equal(s.asked.length, 3)
  assert.equal(view.find({ text: /Refreshes by itself/ }), null)
  await halfMinute(view)
  assert.equal(s.asked.length, 3)
  await view.unmount()
})
test('does not read by itself while the panel is hidden or the list is open', async () => {
  const s = start({ branch: BRANCH, ticket: () => withCi('running') })
  const view = await s.view
  await view.setVisible(false)
  await halfMinute(view)
  assert.equal(s.asked.length, 1)
  await view.setVisible(true)
  await view.press({ text: 'All tickets' })
  await halfMinute(view)
  assert.equal(s.asked.length, 1)
  await view.unmount()
  assert.equal(timers.size, 0)
})
test('keeps what the person reads in an open repo when it refreshes by itself', async () => {
  const s = start({ branch: BRANCH, ticket: () => withCi('running'), actError: 'not merged: main is protected' })
  const view = await s.view
  await view.press({ text: 'one', type: 'Button' })
  await view.press({ text: 'Get latest' })
  await halfMinute(view)
  assert.equal(s.asked.length, 2)
  assert.ok(view.find({ text: 'not merged: main is protected' }))
  await view.unmount()
})
test('looks for the new pipeline for a while after a push', async () => {
  const s = start({ branch: BRANCH, ticket: withPushes })
  const view = await s.view
  await halfMinute(view)
  assert.equal(s.asked.length, 1)
  await pressForAll(view, 'Push all')
  await view.press({ text: 'Push 2 repos' })
  assert.equal(s.asked.length, 2)
  await halfMinute(view)
  assert.equal(s.asked.length, 3)
  // Another ticket was not pushed.
  await view.press({ text: 'All tickets' })
  await view.press(itemOf('OPS-33'))
  await halfMinute(view)
  assert.equal(s.asked.length, 4)
  await view.unmount()
})
test('says that a repo is ready to merge, and since when its MR waits for review', async () => {
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, stage: 'open' as const, repos: [sampleRepo('one', { stage: 'open' })] }) }).view
  assert.equal(view.findAll({ text: 'To merge' }).length, 2)
  assert.ok(view.find({ text: /^waiting for review , MR opened \d+d ago$/ }))
  await view.unmount()
})
test('offers no Get latest on a dev branch', async () => {
  const [branch] = sampleRepo('x').branches
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [sampleRepo('one', { currentBranch: DEV, branches: [{ ...branch, name: DEV, isDev: true }] })] }) }).view
  await view.press({ text: 'one', type: 'Button' })
  assert.equal(view.find({ text: 'Get latest' }), null)
  assert.ok(view.find({ text: 'Terminal' }))
  await view.unmount()
})
test('a dev branch does not colour the card of its repo', async () => {
  const [branch] = sampleRepo('x').branches
  // Red is used for the card and for the badge.
  const countRed = async (isDev: boolean) => {
    const branches = [branch, { ...branch, name: DEV, isDev, mrs: [{ ...branch.mrs[0], ci: 'failed' }] }]
    const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, needs: [], repos: [sampleRepo('one', { branches })] }) }).view
    const count = JSON.stringify(view.tree()).split('"border":"danger"').length - 1
    await view.unmount()
    return count
  }
  assert.deepEqual([await countRed(true), await countRed(false)], [1, 2])
})
test('runs no fetch and other action at the same time', async () => {
  let release = () => {}
  const s = start({ branch: BRANCH, ticket: three, holdFetch: new Promise<void>((done) => { release = done }) })
  const view = await s.view
  await view.press(MORE)
  const pressed = view.press({ text: 'Fetch' })
  await tick()
  assert.ok(view.find({ label: 'Fetching' }))
  assert.equal(view.find(MORE)?.props.disabled, true)
  release()
  await pressed
  assert.equal(view.find(MORE)?.props.disabled, false)
  await view.unmount()
})
test('offers no fetch while another action runs', async () => {
  let release = () => {}
  const s = start({ branch: BRANCH, ticket: three, hold: new Promise<void>((done) => { release = done }) })
  const view = await s.view
  await pressForAll(view, 'Get latest for all')
  const pressed = view.press({ text: 'Update 2 repos' })
  await tick()
  assert.equal(view.find(MORE)?.props.disabled, true)
  release()
  await pressed
  await view.unmount()
})
test('does not look for a new pipeline when nothing was pushed', async () => {
  for (const over of [{ actError: 'not merged: protected' }, { conflict: true }]) {
    const s = start({ branch: BRANCH, ticket: withDev, ...over })
    const view = await s.view
    await view.press({ text: 'web-app', type: 'Button' })
    await view.press({ text: 'Merge to APP-179-dev' })
    await view.press({ text: 'Merge and push' })
    assert.equal(s.acts.length, 1)
    const before = s.asked.length
    await halfMinute(view)
    assert.equal(s.asked.length, before)
    await view.unmount()
  }
})
test('shows who tagged the person, opens the comment, and hides it once done', async () => {
  const s = start({ tags: () => ({ tags: [SAMPLE_TAG], problems: [] }) })
  const view = await s.view
  assert.ok(view.find({ text: 'APP-102 · checkout page' }))
  assert.ok(view.find({ text: '@Lee can you check the totals?' }))
  assert.ok(view.find({ text: /^Sam and 1 more ?, / }))
  await view.press({ text: 'Open comment' })
  assert.deepEqual(s.host.callsOf('shell.openExternal'), [{ url: SAMPLE_TAG.url }])
  await view.press({ text: 'Done' })
  assert.deepEqual(s.doneTags, ['12', '11'])
  assert.equal(view.find({ text: 'Tagged you' }), null)
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('says on a ticket that there are tags, and why some could not be read', async () => {
  const view = await start({ branch: BRANCH, tags: () => ({ tags: [SAMPLE_TAG], problems: ['APP-7: timed out'] }) }).view
  assert.equal(view.find({ text: 'Tagged you' }), null)
  await view.press({ text: 'All tickets · tagged you in 1' })
  assert.ok(view.find({ text: 'Tagged you' }))
  assert.ok(view.find({ text: 'APP-7: timed out' }))
  await view.unmount()
})
test('asks Jira again when Refresh is pressed, and not on every tick', async () => {
  const s = start({ branch: BRANCH })
  const view = await s.view
  await halfMinute(view)
  assert.deepEqual(s.tagsAsked, [false])
  await view.press({ label: 'Refresh' })
  assert.deepEqual(s.tagsAsked, [false, true])
  await view.unmount()
})
test('keeps the actions for all repos in a list until it is opened, coloured where there is something to do', async () => {
  const view = await start({ branch: BRANCH, ticket: mixed }).view
  assert.equal(view.find({ text: 'Fetch' }), null)
  await view.press(MORE)
  const looks = ['Switch all', 'Get latest for all', 'Push all', 'Fetch'].map((text) => view.find({ text })?.props)
  assert.deepEqual(looks.map((props) => [props?.tone, props?.disabled]), [['warning', false], ['success', false], [undefined, true], ['accent', false]])
  assert.ok(view.find({ text: '3 repos on another branch' }))
  assert.ok(view.find({ text: 'Nothing to push' }))
  await view.press(MORE)
  assert.equal(view.find({ text: 'Fetch' }), null)
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('closes the list once an action is chosen, or another ticket opened', async () => {
  const view = await start({ branch: BRANCH, ticket: mixed }).view
  await pressForAll(view, 'Switch all')
  assert.ok(view.find({ label: 'Switch 3 repos to this ticket?' }))
  assert.equal(view.find({ text: 'Fetch' }), null)
  await view.press(MORE)
  await view.press({ text: 'All tickets' })
  await view.press(itemOf('OPS-33'))
  assert.equal(view.find({ text: 'Fetch' }), null)
  await view.unmount()
})
const needing = () => ({ ...SAMPLE, waiting: [], lastWork: null, repos: [sampleRepo('one'), sampleRepo('two')], needs: [
  { repo: 'one', text: 'uncommitted files', url: null, linkText: null, isBroken: false }, { repo: 'two', text: 'CI failed', url: 'https://gitlab.example.com/mr/2', linkText: 'Open !2', isBroken: true }] })
test('shows the repo that needs the person right below, and only once', async () => {
  const s = start({ branch: BRANCH, ticket: needing })
  const view = await s.view
  assert.equal(view.findAll({ text: 'Show repo' }).length, 2)
  assert.equal(view.findAll({ text: /^Open !2$|Open GitLab/ }).length, 1)
  await view.press(view.findAll({ text: 'Show repo' })[0])
  assert.deepEqual(s.changesAsked, ['one'])
  assert.equal(view.findAll({ text: 'one', type: 'Button' }).length, 1)
  assert.ok(view.find({ text: 'one is shown above' }))
  await view.press({ text: 'Open editor' })
  assert.deepEqual(s.acts, [['openEditor', { repo: 'one' }]])
  await view.press({ text: 'Hide repo' })
  assert.equal(view.find({ text: 'Open editor' }), null)
  assert.equal(view.find({ text: 'one is shown above' }), null)
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('folds the list of repos, apart from an open one', async () => {
  const view = await start({ branch: BRANCH, ticket: needing }).view
  const shown = () => ['one', 'two'].filter((text) => view.find({ text, type: 'Button' }))
  assert.deepEqual(shown(), ['one', 'two'])
  await view.press({ text: 'Repos' })
  assert.deepEqual(shown(), [])
  await view.press({ text: 'Repos' })
  await view.press({ text: 'two', type: 'Button' })
  await view.press({ text: 'Repos' })
  assert.deepEqual(shown(), ['two'])
  await view.unmount()
})
test('keeps the repo where it was shown once it needs nothing more, with what was done', async () => {
  let view: TicketView = needing()
  const s = start({ branch: BRANCH, ticket: () => view })
  const mounted = await s.view
  await mounted.press(mounted.findAll({ text: 'Show repo' })[0])
  view = { ...view, needs: [] }
  await mounted.press({ label: 'Refresh' })
  assert.ok(mounted.find({ text: 'one is shown above' }))
  assert.equal(mounted.findAll({ text: 'Open editor' }).length, 1)
  await mounted.press({ text: 'one', type: 'Button' })
  assert.equal(mounted.find({ text: 'one is shown above' }), null)
  assert.equal(mounted.findAll({ text: 'one', type: 'Button' }).length, 1)
  await mounted.unmount()
})
const isDrawn = (view: View) => [view.findAll({ text: 'APP-179', type: 'Heading' }).length, view.errors.length + view.warnings.length]
test('draws a branch with two merge requests that say the same', async () => {
  const repo = sampleRepo('one')
  const mr = (iid: number, into: string | null) => ({ iid, url: `https://gitlab.example.com/${iid}`, state: 'open' as const, draft: false, ci: 'manual', conflict: 'no' as const, createdAt: NOW, review: null, into, releaseCi: null })
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [{ ...repo, branches: [{ ...repo.branches[0], mrs: [mr(1, null), mr(2, 'feature/APP-1')] }] }] }) }).view
  assert.deepEqual(isDrawn(view), [1, 0])
  assert.equal(view.findAll({ text: 'CI manual', type: 'Text' }).length, 2)
  await view.unmount()
})
test('draws two items of one repo that say the same, and opens the repo at one of them', async () => {
  const needs = [1, 2].map((iid) => ({ repo: 'one', text: 'CI failed', url: `https://gitlab.example.com/${iid}`, linkText: `Open !${iid}`, isBroken: true }))
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, waiting: [], needs, repos: [sampleRepo('one')] }) }).view
  assert.deepEqual(isDrawn(view), [1, 0])
  await view.press(view.findAll({ text: 'Show repo' })[1])
  assert.deepEqual([view.findAll({ text: 'one', type: 'Button' }).length, view.findAll({ text: 'Hide repo' }).length], [1, 1])
  await view.unmount()
})
test('draws a merge order that names a repo twice', async () => {
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, record: { ...SAMPLE.record, mergeOrder: ['web-app', 'web-app'] } }) }).view
  assert.deepEqual(isDrawn(view), [1, 0])
  await view.unmount()
})
test('pushes two branches of one repo, and says which is which', async () => {
  const repo = sampleRepo('one')
  const sync = { kind: 'counts' as const, ahead: 2, behind: 0 }
  const s = start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, repos: [{ ...repo, branches: ['feature/APP-179-a', 'feature/APP-179-b'].map((name) => ({ ...repo.branches[0], name, sync })) }] }) })
  const view = await s.view
  await pressForAll(view, 'Push all')
  assert.ok(view.find({ label: 'Push 2 branches?' }))
  assert.ok(view.find({ text: 'one APP-179-b: 2 commits' }))
  await view.press({ text: 'Push 2 branches' })
  assert.deepEqual(s.acts.map(([, input]) => (input as { branch: string }).branch), ['feature/APP-179-a', 'feature/APP-179-b'])
  assert.ok(view.find({ label: '2 of 2 branches pushed' }))
  assert.ok(view.find({ text: 'one APP-179-a: Pushed 2 commits.' }))
  assert.deepEqual(isDrawn(view), [1, 0])
  await view.unmount()
})
/** Two repos on the ticket; `leave` is pressed while the action on the first still runs. */
async function leaving(options: Parameters<typeof start>[0], leave: { text: string; type?: 'Button' }) {
  let release = () => {}
  const hold = new Promise<void>((done) => { release = done })
  const of = (name: string) => { const repo = sampleRepo(name); return { ...repo, checkout: 'ok' as const, currentBranch: repo.branches[0].name } }
  const view = await start({ branch: BRANCH, hold, ticket: () => ({ ...SAMPLE, needs: [], waiting: [], repos: [of('one'), of('two')] }), ...options }).view
  await view.press({ text: 'one', type: 'Button' })
  const pressed = view.press({ text: 'Get latest' })
  await tick()
  const left = view.press(leave)
  await tick()
  release()
  await Promise.all([pressed, left])
  return view
}
test('says what failed when another repo was opened meanwhile, until it is closed', async () => {
  const view = await leaving({ failFor: 'one' }, { text: 'two', type: 'Button' })
  assert.ok(view.find({ text: 'APP-179 one: not merged: main conflicts in a.go' }))
  await view.press({ label: 'Refresh' })
  assert.ok(view.find({ text: 'APP-179 one: not merged: main conflicts in a.go' }))
  await view.press({ text: 'Close' })
  assert.equal(view.find({ text: /not merged/ }), null)
  await view.unmount()
})
test('says that a merge stopped at a conflict when the repo was closed meanwhile', async () => {
  const view = await leaving({ conflict: true }, { text: 'one', type: 'Button' })
  assert.ok(view.find({ text: 'APP-179 one: not merged: main conflicts in a.go' }))
  await view.unmount()
})
test('says what failed on the list too, when the ticket was left meanwhile', async () => {
  const view = await leaving({ failFor: 'one' }, { text: 'All tickets' })
  assert.ok(view.find({ text: 'APP-179 one: not merged: main conflicts in a.go' }))
  await view.unmount()
})
test('shows a ticket by its name, and its status only when that says more than the group', async () => {
  const [item] = LIST
  const tickets = [{ ...item, key: 'APP-1', name: '[Shop App] Pay by card - part 2', status: statusOf('In Review', 'started') }, { ...item, key: 'APP-2', name: 'adhoc cost', status: statusOf('Ready to Test', 'started') },
    { ...item, key: 'APP-3', status: statusOf('IN REVIEW', 'started') }]
  const view = await start({ branch: 'master', list: { tickets } }).view
  assert.ok(view.find({ text: 'Pay by card - part 2', type: 'Text' }))
  assert.ok(view.find({ text: 'Shop App · 10 repos', type: 'Text' }))
  assert.ok(view.find({ text: 'Adhoc cost', type: 'Text' }))
  assert.ok(view.find({ text: 'Ready to Test', type: 'Text' }))
  assert.equal(view.findAll({ text: /^in review$/i, type: 'Text' }).length, 0)
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
const staged = () => ({ ...SAMPLE, needs: [], waiting: [], repos: [sampleRepo('new', { stage: 'code' }), sampleRepo('one', { stage: 'open' }), sampleRepo('two', { stage: 'open' }),
  sampleRepo('old', { stage: 'merged' }), sampleRepo('skipped', { stage: 'code', ignored: true })] })
const reposIn = (view: View) => view.findAll({ text: /^(new|one|two|old|skipped)( \(ignored\))?$/, type: 'Button' }).map(({ text }) => text)
test('splits the repos into a section per stage, with those that need nothing folded', async () => {
  const view = await start({ branch: BRANCH, ticket: staged }).view
  assert.deepEqual(view.findAll({ text: /\(\d\)$/, type: 'Button' }).map(({ text }) => text), ['Code (1)', 'To merge (2)', 'Merged (1)', 'Ignored (1)'])
  assert.deepEqual(reposIn(view), ['new', 'one', 'two'])
  await view.press({ text: 'To merge (2)' })
  await view.press({ text: 'Merged (1)' })
  assert.deepEqual(reposIn(view), ['new', 'old'])
  await view.press({ text: 'To merge (2)' })
  assert.deepEqual(reposIn(view), ['new', 'one', 'two', 'old'])
  assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
  await view.unmount()
})
test('keeps an open repo in sight when its section is folded', async () => {
  const view = await start({ branch: BRANCH, ticket: staged }).view
  await view.press({ text: 'two', type: 'Button' })
  await view.press({ text: 'To merge (2)' })
  assert.deepEqual(reposIn(view), ['new', 'two'])
  await view.unmount()
})
test('shows the repos of the only section, even when they are merged', async () => {
  const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, needs: [], repos: [sampleRepo('old', { stage: 'merged' })] }) }).view
  assert.deepEqual(reposIn(view), ['old'])
  await view.press({ text: 'Merged (1)' })
  assert.deepEqual(reposIn(view), [])
  await view.unmount()
})
const releasedRepo = (name: string, status: string) => {
  const repo = sampleRepo(name, { stage: 'merged' })
  const [branch] = repo.branches
  return { ...repo, branches: [{ ...branch, mrs: [{ ...branch.mrs[0], state: 'merged' as const, releaseCi: { branch: 'main', status, url: null } }] }] }
}
test('opens the merged section while a pipeline after a merge runs or failed', async () => {
  const drawn = async (status: string) => {
    const view = await start({ branch: BRANCH, ticket: () => ({ ...SAMPLE, needs: [], waiting: [], repos: [sampleRepo('new', { stage: 'code' }), releasedRepo('old', status)] }) }).view
    const names = reposIn(view)
    await view.unmount()
    return names
  }
  assert.deepEqual([await drawn('running'), await drawn('failed'), await drawn('success'), await drawn('none')], [['new', 'old'], ['new', 'old'], ['new'], ['new']])
})
