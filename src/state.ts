// What the panel shows and is doing, and everything a press starts.
import { atom, host, on, plugin, read, set, settings, type PanelContext } from 'orca'
import { parseConfig, settingProblems, type SettingProblem } from './config'
import { isCiRunning } from './describe'
import { ticketKeys } from './keys'
import { resetMergeStep } from './merge'
import type { AssignedTicket, BranchChanges, MergeAnswer, MergeView, NeedView, TagsAnswer, TicketListItem, TicketRecord, TicketView } from './protocol'

// A few dozen repos and their merge requests take some seconds; a slow GitLab can take far longer.
const REQUEST_TIMEOUT_MS = 90_000
// The longest Orca allows.
const FETCH_TIMEOUT_MS = 120_000
const REFRESH_MS = 30_000
// GitLab takes some seconds to make the pipeline of a push.
const NEW_CI_MS = 3 * 60_000
const TAGS_EVERY_MS = 5 * 60_000

/** The open ticket; null shows the list. */
export const selected = atom<string | null>(null)
export const ticket = atom<TicketView | null>(null)
export const list = atom<{ tickets: TicketListItem[]; done: TicketListItem[]; assigned: AssignedTicket[]; olderCount: number; problems: string[] } | null>(null)
export const showsDone = atom(false)
/** Comments in Jira that tag the person. */
export const tags = atom<TagsAnswer>({ tags: [], problems: [] })
const tagsAskedAt = atom(0)
export const isLoading = atom(false)
export const isFetching = atom(false)
export const fetchProblems = atom<string[]>([])
/** The repo whose changes are shown, one at a time; what is below belongs to it. */
export const openRepo = atom<string | null>(null)
export const changes = atom<BranchChanges[] | null>(null)
export const openFile = atom<{ branch: string; path: string } | null>(null)
export const diff = atom<{ diff: string; isCut: boolean } | null>(null)
export const repoFailure = atom<string | null>(null)
/** What the last action did. */
export const repoNotice = atom<{ text: string; isDone: boolean } | null>(null)
/** Actions that failed after their repo was closed, so nobody saw it. Kept until the person closes them. */
export const missedFailures = atom<string[]>([])
/** The dev branch that a second press merges into and pushes. */
export const devToConfirm = atom<string | null>(null)
/** A merge that stopped at conflicts; `dev` is null for getting the latest. */
type Conflict = { branch: string; dev: string | null }
export const conflictFound = atom<(Conflict & { message: string }) | null>(null)
export const showsAllDev = atom(false)
/** What needed the person when its repo was opened right below it. `index` is its place, for once it is done. */
export const needShown = atom<{ repo: string; text: string; url: string | null; index: number } | null>(null)
export const isRepoListOpen = atom(true)
/** Sections of that list the person opened or folded; the others are as they start. */
export const sectionsOpen = atom<Record<string, boolean>>({})
/** The list of actions for every repo is open. */
export const showsActions = atom(false)
/** An action or a fetch is changing a repo, so no other may start. */
export const isActing = atom(false)
export type BulkKind = 'switch' | 'latest' | 'push'
export type BulkTarget = { repo: string; branch: string; detail?: string }
export type BulkResults = { kind: BulkKind; items: { repo: string; label: string; text: string; isDone: boolean }[] }
/** The repos that a second press acts on, and those it leaves out. */
export const bulkPlan = atom<{ kind: BulkKind; targets: BulkTarget[]; leftOut: string[] } | null>(null)
export const bulkProgress = atom<string | null>(null)
export const bulkResults = atom<BulkResults | null>(null)
/** Until then a push of the open ticket may get a pipeline that GitLab does not show yet. */
const ciExpectedUntil = atom(0)
export const failure = atom<string | null>(null)
/** Settings to fill in before anything can be read. */
export const missing = atom<SettingProblem[]>([])
/** Null until edited, so the saved order shows. */
export const orderDraft = atom<string | null>(null)

/** Only the newest load may draw: a slow answer must not replace what was opened after it. */
let latestLoad = 0
let followedKey: string | null = null
let keys = ticketKeys([])

/** `isQuiet`: nobody asked, so what is shown in the open repo stays. */
export async function load(isQuiet = false): Promise<void> {
  const mine = ++latestLoad
  const key = read(selected)
  set(isLoading, true)
  set(failure, null)
  try {
    if (key === null) {
      const value = await plugin.request('tickets.list', undefined, { timeoutMs: REQUEST_TIMEOUT_MS })
      if (mine === latestLoad) set(list, value)
    } else {
      const value = await plugin.request('ticket.get', { key }, { timeoutMs: REQUEST_TIMEOUT_MS })
      if (mine !== latestLoad) return
      set(ticket, value)
      if (read(openRepo) !== null && !isQuiet) void loadChanges()
    }
  } catch (error) {
    if (mine === latestLoad) set(failure, (error as Error).message)
  } finally {
    if (mine === latestLoad) set(isLoading, false)
  }
}

/** Apart from the tickets, as Jira takes some seconds. */
export async function loadTags(isFresh: boolean): Promise<void> {
  set(tagsAskedAt, Date.now())
  try {
    set(tags, await plugin.request('tags.get', { isFresh }, { timeoutMs: REQUEST_TIMEOUT_MS }))
  } catch (error) {
    set(tags, { ...read(tags), problems: [(error as Error).message] })
  }
}

export async function finishTags(ids: string[]): Promise<void> {
  try {
    await plugin.request('tags.done', { ids })
  } catch (error) {
    return set(failure, (error as Error).message)
  }
  const { tags: shown, problems } = read(tags)
  set(tags, { tags: shown.filter((tag) => !tag.ids.some((id) => ids.includes(id))), problems })
}

function showRepo(name: string | null): void {
  set(openRepo, name)
  set(changes, null)
  set(openFile, null)
  set(diff, null)
  set(repoFailure, null)
  set(repoNotice, null)
  set(devToConfirm, null)
  set(conflictFound, null)
  resetMergeStep()
  set(showsAllDev, false)
  set(needShown, null)
}

/** Runs `ask`, and drops its answer when another repo or file was opened meanwhile. */
async function askRepo<T>(ask: () => Promise<T>, show: (answer: T) => void): Promise<void> {
  const ticketKey = read(selected)
  const repo = read(openRepo)
  const file = read(openFile)
  const isCurrent = () => read(selected) === ticketKey && read(openRepo) === repo && read(openFile) === file
  set(repoFailure, null)
  try {
    const answer = await ask()
    if (isCurrent()) show(answer)
  } catch (error) {
    if (isCurrent()) set(repoFailure, (error as Error).message)
  }
}

function loadChanges(): Promise<void> {
  const input = { key: read(selected) ?? '', repo: read(openRepo) ?? '' }
  return askRepo(() => plugin.request('repo.changes', input), ({ branches }) => set(changes, branches))
}

export function toggleRepo(name: string, hasBranch: boolean): Promise<void> | void {
  if (read(openRepo) === name) return showRepo(null)
  showRepo(name)
  if (hasBranch) return loadChanges()
}

/** A panel cannot scroll to a repo in the list, so it is shown where it was asked for. */
export function showNeed({ repo, text, url }: NeedView, index: number, hasBranch: boolean): Promise<void> | void {
  showRepo(repo)
  set(needShown, { repo, text, url, index })
  if (hasBranch) return loadChanges()
}
export const hideNeed = () => showRepo(null)

export function showFile(branch: string, path: string): Promise<void> {
  const input = { key: read(selected) ?? '', repo: read(openRepo) ?? '', branch, path }
  set(openFile, { branch, path })
  set(diff, null)
  return askRepo(() => plugin.request('repo.diff', input), (answer) => set(diff, answer))
}

/** Runs an action on the open repo; `isChange`: it alters the repo, so everything is read again. True when it did what was asked. */
export async function act(action: () => Promise<MergeAnswer | { done: true }>, isChange: boolean, conflict: Conflict | null = null): Promise<boolean> {
  if (read(isActing)) return false
  set(isActing, true)
  set(repoNotice, null)
  set(devToConfirm, null)
  set(conflictFound, null)
  set(repoFailure, null)
  const [ticketKey, repo] = [read(selected), read(openRepo)]
  const isShown = () => read(selected) === ticketKey && read(openRepo) === repo
  const fail = (message: string) =>
    isShown() ? set(repoFailure, message) : set(missedFailures, [...read(missedFailures), `${ticketKey} ${repo}: ${message}`])
  let isAnswered = false
  let isDone = false
  try {
    const answer = await action()
    isAnswered = true
    const hasConflict = 'hasConflict' in answer && answer.hasConflict === true
    isDone = !hasConflict
    if ('message' in answer) {
      const { message } = answer
      if (hasConflict && !isShown()) fail(message)
      else if (hasConflict && conflict) set(conflictFound, { ...conflict, message })
      else if (isShown()) set(repoNotice, { text: message, isDone })
    }
  } catch (error) {
    fail((error as Error).message)
  }
  set(isActing, false)
  if (isAnswered && isChange) await load()
  return isDone
}

/** After `work`, which pushes when it succeeds. */
async function andExpectCi(key: string, work: Promise<boolean>): Promise<void> {
  if (await work && read(selected) === key) expectCi()
}

export const changeOptions = { timeoutMs: FETCH_TIMEOUT_MS }
/** Opens the repo first, as a refusal is shown inside it. */
export const switchTo = (key: string, repo: string, branch: string) => {
  if (read(openRepo) !== repo) showRepo(repo)
  return act(() => plugin.request('repo.switch', { key, repo, branch }, changeOptions), true)
}
export const pull = (key: string, repo: string, branch: string) =>
  act(() => plugin.request('repo.pull', { key, repo, branch }, changeOptions), true)

export const push = (key: string, repo: string, branch: string) =>
  andExpectCi(key, act(() => plugin.request('repo.push', { key, repo, branch }, changeOptions), true))
export const getLatest = (key: string, repo: string, branch: string) =>
  act(() => plugin.request('repo.getLatest', { key, repo, branch }, changeOptions), true, { branch, dev: null })
export const mergeToDev = (key: string, repo: string, branch: string, dev: string) =>
  andExpectCi(key, act(() => plugin.request('repo.mergeToDev', { key, repo, branch, dev }, changeOptions), true, { branch, dev }))
/** Opens the repo first, as the answer is shown inside it. */
export const actIn = (repo: string, action: Parameters<typeof act>[0], isChange: boolean) => {
  if (read(openRepo) !== repo) showRepo(repo)
  return act(action, isChange)
}
export const resolveConflict = (key: string, repo: string, { branch, dev }: Conflict) =>
  act(() => plugin.request('repo.resolve', { key, repo, branch, dev }, changeOptions), true)
export const finishMerge = (key: string, repo: string, { branch, into }: MergeView) =>
  andExpectCi(key, actIn(repo, () => plugin.request('repo.finishMerge', { key, repo, branch, into }, changeOptions), true))
export const cancelMerge = (key: string, repo: string, { branch, into }: MergeView) =>
  actIn(repo, () => plugin.request('repo.cancelMerge', { key, repo, branch, into }, changeOptions), true)

export function open(key: string | null): Promise<void> {
  set(selected, key)
  set(ticket, null)
  set(fetchProblems, [])
  set(bulkPlan, null)
  set(bulkResults, null)
  set(ciExpectedUntil, 0)
  set(showsActions, false)
  showRepo(null)
  set(orderDraft, null)
  return load()
}

/** Opens the ticket of the focused workspace, only when that ticket changes. */
function follow(branch: string | undefined): boolean {
  const key = keys.findIn(branch ?? '')[0] ?? null
  if (key === null || key === followedKey) return false
  followedKey = key
  void open(key)
  return true
}

/** Leaves whatever was open, and drops its answer if it is still on the way. */
function showSetup(): void {
  latestLoad++
  set(selected, null)
  set(ticket, null)
  set(list, null)
  set(failure, null)
  set(isLoading, false)
}

async function start(): Promise<void> {
  const values = await settings.get()
  const problems = settingProblems(values)
  set(missing, problems)
  if (problems.length > 0) return showSetup()
  keys = parseConfig(values, '').keys
  void loadTags(false)
  if (read(selected) !== null) return load()
  followedKey = null
  const context = await host.call('workspace.readContext')
  if (!follow(context?.branch) && read(selected) === null) await load()
}

export const restart = () => start().catch((error: Error) => set(failure, error.message))

export function expectCi(): void {
  set(ciExpectedUntil, Date.now() + NEW_CI_MS)
}

/** Reads the open ticket again while its CI runs. */
function refresh(): void {
  const view = read(ticket)
  if (!view || read(isLoading) || read(isFetching) || read(isActing)) return
  if (isCiRunning(view.repos) || Date.now() < read(ciExpectedUntil)) void load(true)
}

export function setup(ctx: PanelContext): void {
  const timer = setInterval(() => {
    if (read(ctx.visible)) refresh()
    // Also when it cannot be seen, as the worker then tells what is new.
    if (read(missing).length === 0 && Date.now() - read(tagsAskedAt) >= TAGS_EVERY_MS) void loadTags(false)
  }, REFRESH_MS)
  ctx.signal.addEventListener('abort', () => clearInterval(timer))
  void restart()
  ctx.subscriptions.push(settings.onDidChange(() => void restart()))
  ctx.subscriptions.push(on('workspace.changed', ({ context }) => void follow(context?.branch)))
}

export async function fetchRepos(key: string): Promise<void> {
  if (read(isActing)) return
  set(isActing, true)
  set(isFetching, true)
  set(fetchProblems, [])
  try {
    const { problems } = await plugin.request('ticket.fetch', { key }, { timeoutMs: FETCH_TIMEOUT_MS })
    if (read(selected) !== key) return
    set(fetchProblems, problems)
    await load()
  } catch (error) {
    if (read(selected) === key) set(failure, (error as Error).message)
  } finally {
    set(isFetching, false)
    set(isActing, false)
  }
}

export async function saveRecord(change: Partial<TicketRecord>): Promise<boolean> {
  const current = read(ticket)
  if (!current) return false
  try {
    await plugin.request('record.save', { key: current.key, record: { ...current.record, ...change } })
  } catch (error) {
    set(failure, (error as Error).message)
    return false
  }
  await load()
  return true
}

export async function saveOrder(): Promise<void> {
  const mergeOrder = (read(orderDraft) ?? '').split('\n').map((line) => line.trim()).filter(Boolean)
  if (await saveRecord({ mergeOrder })) set(orderDraft, null)
}
