/// <reference types="node" />
import { realpath } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import type { PluginRequests } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { openEditor, ToolError } from './exec'
import { fetchOrigin, findRepos, readBranchKeys, readChanges, readDiff, readRepo } from './git'
import { ConflictError, getLatest, mergeToDev, pullBranch, pushBranch, switchBranch } from './git-merge'
import { readDev, readMrs, type Get } from './gitlab'
import type { Config } from './config'
import { isJiraAddress, parseTickets, readJiraTickets, type JiraTicket, type JiraTags, type SearchJira } from './jira'
import type { TicketKeys } from './keys'
import { type MergeAnswer, LISTED_WEEKS, type TicketListItem, type TicketView } from './protocol'
import { cancelMerge, finishMerge, readMerge, startMerge } from './resolve'
import { loadRecord, saveRecord } from './record'
import { buildTicket, STALLED_AFTER_MS } from './rules'
import { watchTags } from './tags'

export type Deps = {
  /** Read on every request, so a changed setting applies at once. */
  loadConfig: () => Promise<Config>
  /** Folder that holds one JSON file per ticket. */
  records: string
  getFrom: (host: string) => Get
  searchJira: SearchJira
  assignedInJira: () => Promise<unknown>
  jiraTags: JiraTags
  now: () => number
}

function requireKey(keys: TicketKeys, text: string): string {
  const key = keys.parse(String(text))
  if (!key) throw new Error(`"${text}" is not a ticket key`)
  return key
}

/** Reads every repo; one that fails becomes a problem and does not hide the others. */
async function readAll<T>(root: string, read: (path: string) => Promise<T>) {
  const problems: string[] = []
  const paths = await findRepos(root)
  const answers = await Promise.all(
    paths.map(async (path) => {
      try {
        return [{ name: basename(path), value: await read(path) }]
      } catch (error) {
        problems.push(`${basename(path)}: ${(error as Error).message}`)
        return []
      }
    })
  )
  return { found: answers.flat(), problems }
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/** The first of the most common ones; empty when there are none. */
function mostCommon(names: string[]): string {
  const countOf = (name: string) => names.filter((other) => other === name).length
  return names.reduce((best, name) => (countOf(name) > countOf(best) ? name : best), names[0] ?? '')
}

type FromJira = { listed: Map<string, JiraTicket>; assigned: Map<string, JiraTicket>; problems: string[] }

/** Jira is optional: without it, or when it cannot be read, the list still has every ticket with a branch. */
async function askJira({ searchJira, assignedInJira }: Deps, keys: string[]): Promise<FromJira> {
  try {
    const [listed, assigned] = await Promise.all([readJiraTickets(searchJira, keys), assignedInJira().then(parseTickets)])
    return { listed, assigned, problems: [] }
  } catch (error) {
    const isMissing = error instanceof ToolError && error.code === 'ENOENT'
    const problems = isMissing ? [] : [`Jira: ${(error as Error).message}. So tickets are not sorted by status, and finished ones are listed too`]
    return { listed: new Map(), assigned: new Map(), problems }
  }
}

async function listTickets(deps: Deps): Promise<PluginRequests['tickets.list']['output']> {
  const { now } = deps
  const { root, keys, ticketUrl } = await deps.loadConfig()
  const { found, problems } = await readAll(root, (path) => readBranchKeys(path, keys))
  const tickets = new Map<string, TicketListItem>()
  const names = new Map<string, string[]>()
  for (const { name, value } of found) {
    for (const { key, lastCommitAt, names: found } of value) {
      names.set(key, [...(names.get(key) ?? []), ...found])
      const seen = tickets.get(key)
      const isNewer = !seen || lastCommitAt > seen.lastCommitAt
      const newest = isNewer ? { lastCommitAt, latestRepo: name } : seen
      tickets.set(key, {
        key,
        name: mostCommon(names.get(key) ?? []),
        status: null,
        repoCount: (seen?.repoCount ?? 0) + 1,
        lastCommitAt: newest.lastCommitAt,
        latestRepo: newest.latestRepo,
        stalled: now() - newest.lastCommitAt > STALLED_AFTER_MS
      })
    }
  }
  const recent = [...tickets.values()].filter((ticket) => now() - ticket.lastCommitAt <= LISTED_WEEKS * WEEK_MS)
  const jira = isJiraAddress(ticketUrl) ? await askJira(deps, recent.map(({ key }) => key)) : null
  const listed = recent.map((ticket) => {
    const known = jira?.listed.get(ticket.key)
    return known ? { ...ticket, name: ticket.name || known.title, status: known.status } : ticket
  })
    .sort((a, b) => b.lastCommitAt - a.lastCommitAt)
  const isDone = ({ status }: TicketListItem) => status?.stage === 'done'
  // Not in `recent`, which leaves out tickets whose branch is old.
  const hasNoBranch = (key: string) => keys.parse(key) !== null && !tickets.has(key)
  return {
    tickets: listed.filter((ticket) => !isDone(ticket)),
    done: listed.filter(isDone),
    assigned: [...jira?.assigned ?? []].filter(([key]) => hasNoBranch(key))
      .map(([key, { title, status }]) => ({ key, name: title, status, url: `${ticketUrl}${key}` })),
    olderCount: tickets.size - recent.length,
    problems: [...problems, ...jira?.problems ?? []]
  }
}

export async function getTicket({ loadConfig, records, getFrom, now }: Deps, text: string): Promise<TicketView> {
  const config = await loadConfig()
  const { root, host, releaseBranch, keys, ticketUrl } = config
  const key = requireKey(keys, text)
  const [{ found, problems }, { record, problem }] = await Promise.all([
    readAll(root, async (path) => {
      const repo = await readRepo(path, key, config)
      return { repo, merge: await readMerge(path, repo, releaseBranch) }
    }),
    loadRecord(records, key)
  ])
  const repos = found.map(({ value }) => value.repo)
  const merges = Object.fromEntries(found.flatMap(({ value: { repo, merge } }) => (merge ? [[repo.project, merge]] : [])))
  const localBranches = repos.flatMap((repo) =>
    repo.branches.map((branch) => ({ project: repo.project, branch: branch.name }))
  )
  const get = getFrom(host)
  const [result, pipelines] = await Promise.all([
    readMrs(key, localBranches, { get, keys, host, releaseBranch }),
    Promise.all(repos.filter(({ branches, devBranches }) => branches.length > 0 && devBranches.length > 0)
      .map(async ({ project, devBranches: [dev] }) => [project, await readDev(get, host, project, dev.name)] as const))
  ])
  return buildTicket({ key, keys, host, url: ticketUrl && ticketUrl + key, releaseBranch, now: now(), repos, ...result, devPipelines: Object.fromEntries(pipelines), merges, record, problems: problem ? [...problems, problem] : problems })
}

/** At once: GitLab's SSH server may drop connections when many are opened together. */
const FETCHES_AT_ONCE = 5

async function fetchTicket({ loadConfig, records }: Deps, text: string): Promise<{ problems: string[] }> {
  const { root, keys } = await loadConfig()
  const key = requireKey(keys, text)
  const [paths, { record }] = await Promise.all([findRepos(root), loadRecord(records, key)])
  const wanted = paths.filter((path) => !record.ignoreRepos.includes(basename(path)))
  const problems: string[] = []
  const work = async () => {
    for (let path = wanted.shift(); path; path = wanted.shift()) {
      try {
        const found = await readBranchKeys(path, keys)
        if (found.some((item) => item.key === key)) await fetchOrigin(path)
      } catch (error) {
        problems.push(`${basename(path)}: ${(error as Error).message}`)
      }
    }
  }
  await Promise.all(Array.from({ length: FETCHES_AT_ONCE }, work))
  return { problems: problems.sort() }
}

/** Finds a repo by the name the panel shows. */
async function findRepo({ root }: Config, repo: string): Promise<string> {
  const path = (await findRepos(root)).find((candidate) => basename(candidate) === repo)
  if (!path) throw new Error(`no repo ${repo} in the repos folder`)
  return path
}

async function findBranches(config: Config, text: string, repo: string) {
  const key = requireKey(config.keys, text)
  const path = await findRepo(config, repo)
  const { branches, devBranches } = await readRepo(path, key, config)
  return { key, path, branches, names: branches.map((branch) => branch.name), devBranches }
}

/** The repo's path, once `branch` is known to be one of the ticket's. */
async function requireBranch(config: Config, input: { key: string; repo: string; branch: string }): Promise<string> {
  const { key, path, names } = await findBranches(config, input.key, input.repo)
  if (!names.includes(input.branch)) throw new Error(`${input.branch} is not a branch of ${key}`)
  return path
}

const isInside = (path: string, folder: string) => path === folder || path.startsWith(folder + sep)

/** The innermost workspace of this computer that holds `path`: Orca opens files and terminals in one. */
async function findWorkspace(orca: OrcaWorkerApi, path: string, { root }: Config) {
  const { workspaces } = await orca.host.call('workspace.list')
  const [nearest] = workspaces
    .filter((workspace) => (workspace.hostId ?? 'local') === 'local' && isInside(path, workspace.path))
    .sort((a, b) => b.path.length - a.path.length)
  if (!nearest) throw new Error(`Add ${root} to Orca as a project first`)
  return nearest
}

async function openFile(orca: OrcaWorkerApi, config: Config, repo: string, file: string): Promise<void> {
  const folder = await findRepo(config, repo)
  const path = join(folder, file)
  const real = await realpath(path).catch(() => null)
  if (real === null || !isInside(real, await realpath(folder))) throw new Error(`${file} is not in ${repo} now`)
  const workspace = await findWorkspace(orca, path, config)
  await orca.host.call('editor.open', { workspaceId: workspace.id, path: relative(workspace.path, path) })
}

async function openTerminal(orca: OrcaWorkerApi, config: Config, repo: string): Promise<void> {
  const path = await findRepo(config, repo)
  const { id: workspaceId } = await findWorkspace(orca, path, config)
  // The terminal acts on control characters even inside quotes, and shells differ on backslashes.
  if (/[\\\p{Cc}]/u.test(path)) throw new Error(`${repo} cannot be opened in a terminal: its folder name has unusual characters`)
  const command = `cd '${path.replaceAll("'", "'\\''")}'`
  const { terminalId } = await orca.host.call('terminal.create', { workspaceId, title: repo, command })
  await orca.host.call('terminal.focus', { terminalId })
}

/** As `requireBranch`, but not for a dev branch: those are shared, and only take merges. */
async function requireOwnBranch(config: Config, input: { key: string; repo: string; branch: string }) {
  const { key, path, branches, devBranches } = await findBranches(config, input.key, input.repo)
  const branch = branches.find(({ name }) => name === input.branch)
  if (!branch) throw new Error(`${input.branch} is not a branch of ${key}`)
  if (branch.isDev) throw new Error(`${input.branch} is itself a dev branch`)
  return { path, devBranches }
}

const DONE = { done: true } as const

/** A conflict is an answer rather than a failure, as the person can go on from it. */
const orConflict = (work: Promise<string>): Promise<MergeAnswer> => work.then((message) => ({ message }), (error) => {
  if (error instanceof ConflictError) return { message: error.message, hasConflict: true }
  throw error
})

/** The merge the person sees, unless the repo has moved on since. */
async function requireMerge(config: Config, { key, repo, branch, into }: { key: string; repo: string; branch: string; into: string }) {
  const path = await findRepo(config, repo)
  const merge = await readMerge(path, await readRepo(path, requireKey(config.keys, key), config), config.releaseBranch)
  if (merge?.branch !== branch || merge.into !== into) throw new Error(`that is not the merge that is under way in ${repo}`)
  return { path, merge }
}

export function register(orca: OrcaWorkerApi, deps: Deps): void {
  const tags = watchTags(orca, deps)
  orca.events.on('workspace.changed', () => tags.onEvent())
  orca.panels.handle('tags.get', ({ isFresh }) => tags.get(isFresh))
  orca.panels.handle('tags.done', async ({ ids }) => {
    await tags.markDone(ids)
    return DONE
  })
  orca.panels.handle('tickets.list', () => listTickets(deps))
  orca.panels.handle('ticket.get', ({ key }) => getTicket(deps, key))
  orca.panels.handle('ticket.fetch', ({ key }) => fetchTicket(deps, key))
  orca.panels.handle('repo.changes', async ({ key, repo }) => {
    const config = await deps.loadConfig()
    const { path, names } = await findBranches(config, key, repo)
    return { branches: await Promise.all(names.map((name) => readChanges(path, name, config.releaseBranch))) }
  })
  orca.panels.handle('repo.diff', async (input) => {
    const config = await deps.loadConfig()
    return readDiff(await requireBranch(config, input), input.branch, input.path, config.releaseBranch)
  })
  orca.panels.handle('repo.switch', async (input) => {
    await switchBranch(await requireBranch(await deps.loadConfig(), input), input.branch)
    return DONE
  })
  orca.panels.handle('repo.pull', async (input) => {
    await pullBranch(await requireBranch(await deps.loadConfig(), input), input.branch)
    return DONE
  })
  orca.panels.handle('repo.push', async (input) => {
    const { path } = await requireOwnBranch(await deps.loadConfig(), input)
    return { message: await pushBranch(path, input.branch) }
  })
  orca.panels.handle('repo.getLatest', async (input) => {
    const config = await deps.loadConfig()
    const { path } = await requireOwnBranch(config, input)
    return orConflict(getLatest(path, input.branch, config.releaseBranch))
  })
  orca.panels.handle('repo.mergeToDev', async (input) => {
    const { path, devBranches } = await requireOwnBranch(await deps.loadConfig(), input)
    if (!devBranches.some(({ name }) => name === input.dev)) throw new Error(`${input.dev} is not a dev branch of ${input.repo}`)
    return orConflict(mergeToDev(path, input.branch, input.dev))
  })
  orca.panels.handle('repo.resolve', async ({ dev, ...input }) => {
    const config = await deps.loadConfig()
    const { path, devBranches } = await requireOwnBranch(config, input)
    if (dev !== null && !devBranches.some(({ name }) => name === dev)) throw new Error(`${dev} is not a dev branch of ${input.repo}`)
    const { branch } = input
    await startMerge(path, dev === null ? { branch, into: branch, from: config.releaseBranch } : { branch, into: dev, from: branch })
    try {
      await openEditor(config.editor, path)
    } catch (error) {
      return { message: `The merge has started, but ${(error as Error).message}` }
    }
    return { message: `The merge has started. Resolve the conflicts in ${basename(config.editor)}, then finish it here.` }
  })
  orca.panels.handle('repo.openEditor', async ({ repo }) => {
    const config = await deps.loadConfig()
    await openEditor(config.editor, await findRepo(config, repo))
    return DONE
  })
  orca.panels.handle('repo.finishMerge', async (input) => {
    const { path, merge } = await requireMerge(await deps.loadConfig(), input)
    return orConflict(finishMerge(path, merge))
  })
  orca.panels.handle('repo.cancelMerge', async (input) => {
    const { path, merge } = await requireMerge(await deps.loadConfig(), input)
    await cancelMerge(path, merge)
    return DONE
  })
  orca.panels.handle('repo.openFile', async ({ repo, path }) => {
    await openFile(orca, await deps.loadConfig(), repo, path)
    return DONE
  })
  orca.panels.handle('repo.openTerminal', async ({ repo }) => {
    await openTerminal(orca, await deps.loadConfig(), repo)
    return DONE
  })
  orca.panels.handle('record.save', async ({ key, record }) => {
    const { keys } = await deps.loadConfig()
    await saveRecord(deps.records, requireKey(keys, key), record)
    return { saved: true as const }
  })
}
