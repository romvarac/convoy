// Turns what git and GitLab said into what the panel shows. No I/O here.
import { CI_RUNNING, RELEASE_CI_BROKEN } from './describe'
import { isDevName, type TicketKeys } from './keys'
import type { BranchView, MrView, MergeView, NeedView, Pipeline, RepoView, Stage, Sync, TicketRecord, TicketView, WaitView, DevBranch } from './protocol'

export const STALLED_AFTER_MS = 3 * 24 * 60 * 60 * 1000

export type GitBranch = {
  name: string
  originSha: string | null
  ahead: number
  behind: number
  lastCommitAt: number
  /** Newest commit made on it that is not in the release branch. */
  unreleasedAt: number | null
  /** Tickets are merged into it for testing. */
  isDev: boolean
  /** Commits of the release branch that it lacks; null when that branch is not known. */
  behindRelease: number | null
  /** Commits that the most recently used dev branch lacks; null when there is no dev branch. */
  notInDev: number | null
}

export type GitRepo = {
  name: string
  /** GitLab path, such as `team/web-app`. */
  project: string
  currentBranch: string | null
  dirty: boolean
  /** Only this ticket's branches. */
  branches: GitBranch[]
  /** The dev branch set for the repo, or every one on origin, the likeliest first. */
  devBranches: DevBranch[]
  /** The person's newest commit on those branches. */
  lastOwn: { at: number; subject: string } | null
}

export type Mr = {
  project: string
  iid: number
  url: string
  title: string
  state: 'open' | 'merged'
  draft: boolean
  sourceBranch: string
  targetBranch: string
  sha: string
  ci: string
  conflict: MrView['conflict']
  createdAt: number
  mergedAt: number | null
  review: MrView['review']
  releaseCi: MrView['releaseCi']
  /** Only read when the branch is not in the local clone. */
  committedAt: number | null
}

export type TicketInput = {
  key: string
  keys: TicketKeys
  /** GitLab's host name. */
  host: string
  url: string | null
  releaseBranch: string
  now: number
  repos: GitRepo[]
  mrs: Mr[]
  /** Why the search by title failed, if it did. */
  searchFailure: string | null
  /** Why reading one project failed, by GitLab path. */
  projectFailures: Record<string, string>
  /** Of the dev branch each project offers first, by GitLab path. */
  devPipelines: Record<string, Pipeline>
  /** Under way in the repos, by GitLab path. */
  merges: Record<string, MergeView>
  record: TicketRecord
  problems: string[]
}

const STAGES: Stage[] = ['code', 'ci', 'open', 'merged']
// `manual` waits for someone to press a button; it does not mean a required job failed.
const CI_NOT_BLOCKING = new Set(['success', 'manual', 'none'])
const CI_NEEDS_PERSON: Record<string, string> = { failed: 'CI failed', canceled: 'CI cancelled', skipped: 'CI skipped' }

/** Lower shows first. Up to `conflict`, something is broken. */
const URGENCY = { ci: 0, conflict: 1, comments: 2, pull: 3, push: 4, dirty: 5, noMr: 6, draft: 7, title: 8 }
type Need = Omit<NeedView, 'isBroken'> & { urgency: number }

const shortBranch = (name: string) => name.slice(name.lastIndexOf('/') + 1)
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

function leastAdvanced(stages: Stage[]): Stage {
  return STAGES[Math.min(...stages.map((stage) => STAGES.indexOf(stage)))]
}

/** The merge requests that decide a repo's stage: drafts count only when there is nothing else. */
function decidingMrs(mrs: Mr[]): Mr[] {
  const ready = mrs.filter((mr) => mr.state === 'open' && !mr.draft)
  return ready.length > 0 ? ready : mrs.filter((mr) => mr.state === 'merged')
}

function repoStage(mrs: Mr[], lookupFailed: boolean): Stage | null {
  const deciding = decidingMrs(mrs)
  if (lookupFailed || deciding.some((mr) => mr.state === 'open' && mr.ci === 'unknown')) return null
  if (deciding.length === 0) return 'code'
  return leastAdvanced(
    deciding.map((mr) => (mr.state === 'merged' ? 'merged' : CI_NOT_BLOCKING.has(mr.ci) ? 'open' : 'ci'))
  )
}

function branchSync(branch: GitBranch, mrs: Mr[]): Sync {
  const open = mrs.find((mr) => mr.state === 'open' && mr.sourceBranch === branch.name)
  if (open && open.sha !== branch.originSha) return { kind: 'fetch-needed' }
  if (branch.originSha === null) return { kind: 'not-pushed' }
  return { kind: 'counts', ahead: branch.ahead, behind: branch.behind }
}

function syncNeed(sync: Sync): { text: string; urgency: number } | null {
  if (sync.kind === 'fetch-needed') return { text: 'fetch needed', urgency: URGENCY.pull }
  if (sync.kind === 'not-pushed') return { text: 'branch not pushed', urgency: URGENCY.push }
  const parts = [sync.behind > 0 && `pull ${sync.behind}`, sync.ahead > 0 && `push ${sync.ahead}`].filter(Boolean)
  if (parts.length === 0) return null
  return { text: parts.join(', '), urgency: sync.behind > 0 ? URGENCY.pull : URGENCY.push }
}

function viewMr(mr: Mr, releaseBranch: string): MrView {
  const { iid, url, state, draft, ci, conflict, createdAt, review, releaseCi } = mr
  return { iid, url, state, draft, ci, conflict, createdAt, review, releaseCi, into: mr.targetBranch === releaseBranch ? null : mr.targetBranch }
}

/** Branches with commits made after the last merge, and no open merge request to carry them. */
function newWork(local: GitBranch[], mrs: Mr[]): GitBranch[] {
  const lastMergeAt = Math.max(...mrs.map((mr) => mr.mergedAt ?? -Infinity))
  if (lastMergeAt === -Infinity) return []
  const hasOpenMr = (branch: GitBranch) => mrs.some((mr) => mr.state === 'open' && mr.sourceBranch === branch.name)
  // By date, as a squashed merge leaves the branch's own commits out of the release branch.
  return local.filter((branch) => branch.unreleasedAt !== null && branch.unreleasedAt > lastMergeAt && !hasOpenMr(branch))
}

function checkoutOf(git: GitRepo | undefined, own: GitBranch[]): RepoView['checkout'] {
  if (!git) return 'not-cloned'
  if (own.length === 0) return 'no-local-branch'
  return own.some((branch) => branch.name === git.currentBranch) ? 'ok' : 'other-branch'
}

function devMergeOf({ project, branches, currentBranch, devBranches }: GitRepo, pipelines: TicketInput['devPipelines']): RepoView['devMerge'] {
  const own = branches.filter(({ isDev }) => !isDev)
  // Of several, only the checked-out one is surely meant.
  const branch = own.length === 1 ? own[0] : own.find(({ name }) => name === currentBranch)
  if (!branch || branch.notInDev === null) return null
  return { branch: branch.name, targets: devBranches, missing: branch.notInDev, pipeline: pipelines[project] ?? null }
}

/**
 * The work of the ticket itself. A dev branch takes many tickets, so neither its commits nor its own merge
 * request count, even when its name has the key. Where there is nothing else, it may be the ticket branch.
 */
function ownWork(git: GitRepo | undefined, mrs: Mr[], { releaseBranch, keys }: TicketInput): { branches: GitBranch[]; mrs: Mr[] } {
  const isDev = (name: string) => isDevName(name) || (git?.devBranches.some((dev) => dev.name === name) ?? false)
  // Work built on another ticket goes into that one's branch first. Any other branch, such as `develop`, releases nothing.
  const isTicketBranch = (name: string) => keys.findIn(name).length > 0 && !isDev(name)
  const all = { branches: git?.branches ?? [], mrs: mrs.filter((mr) => mr.targetBranch === releaseBranch || isTicketBranch(mr.targetBranch)) }
  const own = { branches: all.branches.filter((branch) => !branch.isDev), mrs: all.mrs.filter((mr) => !isDev(mr.sourceBranch)) }
  return own.branches.length + own.mrs.length > 0 ? own : all
}

function buildRepo(project: string, git: GitRepo | undefined, allMrs: Mr[], input: TicketInput) {
  const name = git?.name ?? project.slice(project.lastIndexOf('/') + 1)
  const { branches: own, mrs } = ownWork(git, allMrs, input)
  // A search that failed may have hidden a merge request, so "none found" proves nothing.
  const lookupFailed = project in input.projectFailures || (input.searchFailure !== null && mrs.length === 0)
  const local = git?.branches ?? []
  const mrStage = repoStage(mrs, lookupFailed)
  const unmergedWork = mrStage === 'merged' ? newWork(own, mrs) : []
  const stage = unmergedWork.length > 0 ? 'code' : mrStage
  const isMerged = stage === 'merged'

  const newMrUrl = (branch: GitBranch) => {
    const hasOpenMr = mrs.some((mr) => mr.state === 'open' && mr.sourceBranch === branch.name)
    if (stage === null || isMerged || hasOpenMr || !own.includes(branch) || branch.originSha === null || branch.unreleasedAt === null) return null
    const query = new URLSearchParams({
      'merge_request[source_branch]': branch.name,
      'merge_request[target_branch]': input.releaseBranch
    })
    return `https://${input.host}/${project}/-/merge_requests/new?${query}`
  }
  const branches: BranchView[] = local.map((branch) => ({
    name: branch.name,
    sync: isMerged ? null : branchSync(branch, allMrs),
    mrs: allMrs.filter((mr) => mr.sourceBranch === branch.name).map((mr) => viewMr(mr, input.releaseBranch)),
    createMrUrl: newMrUrl(branch),
    isDev: branch.isDev,
    behindRelease: branch.behindRelease && !branch.isDev && !isMerged ? { name: input.releaseBranch, commits: branch.behindRelease } : null
  }))
  const elsewhere = allMrs.filter((mr) => !local.some((branch) => branch.name === mr.sourceBranch) && (mrs.includes(mr) || mr.targetBranch !== input.releaseBranch))
  if (elsewhere.length > 0) branches.push({ name: null, sync: null, mrs: elsewhere.map((mr) => viewMr(mr, input.releaseBranch)), createMrUrl: null, isDev: false, behindRelease: null })

  const ownViews = branches.filter(({ name }) => own.some((branch) => branch.name === name))
  const dates = [...own.map((branch) => branch.lastCommitAt), ...elsewhere.flatMap((mr) => mr.committedAt ?? [])]
  const lastCommitAt = dates.length > 0 ? Math.max(...dates) : null
  const view: RepoView = {
    name,
    ignored: input.record.ignoreRepos.includes(name),
    checkout: checkoutOf(git, own),
    currentBranch: git?.currentBranch ?? null,
    dirty: git?.dirty ?? false,
    stage,
    lastCommitAt,
    lastCommitUncertain: ownViews.some((branch) => branch.sync?.kind === 'fetch-needed'),
    stalled: !isMerged && lastCommitAt !== null && input.now - lastCommitAt > STALLED_AFTER_MS,
    branches,
    devMerge: git && !isMerged ? devMergeOf(git, input.devPipelines) : null,
    merge: input.merges[project] ?? null
  }

  const needs: Need[] = []
  const waiting: WaitView[] = []
  const linkTo = (mr: Mr) => ({ url: mr.url, linkText: `Open !${mr.iid}` })
  const NO_LINK = { url: null, linkText: null }
  const need = (urgency: number, text: string, mr?: Mr) => needs.push({ repo: name, text, urgency, ...(mr ? linkTo(mr) : NO_LINK) })
  const needMr = (text: string, url: string | null | undefined) =>
    needs.push({ repo: name, text, urgency: URGENCY.noMr, ...(url ? { url, linkText: 'Create MR' } : NO_LINK) })
  if (!isMerged) {
    for (const mr of decidingMrs(mrs)) {
      if (CI_NEEDS_PERSON[mr.ci]) need(URGENCY.ci, CI_NEEDS_PERSON[mr.ci], mr)
      if (mr.conflict === 'yes') need(URGENCY.conflict, 'resolve conflict', mr)
      if (mr.review?.openComments) need(URGENCY.comments, plural(mr.review.openComments, 'open comment'), mr)
      else if (mr.review?.hasReviewer && !mr.review.approved) {
        waiting.push({ repo: name, text: 'waiting for review', since: mr.createdAt, ...linkTo(mr) })
      }
      const isCiPending = mr.state === 'open' && mr.ci !== 'unknown' && !CI_NOT_BLOCKING.has(mr.ci) && !CI_NEEDS_PERSON[mr.ci]
      if (isCiPending) waiting.push({ repo: name, text: `CI ${mr.ci.replaceAll('_', ' ')}`, since: null, ...linkTo(mr) })
    }
    for (const branch of unmergedWork) {
      const on = own.length > 1 ? ` on ${shortBranch(branch.name)}` : ''
      needMr(`new work without an MR${on}`, newMrUrl(branch))
    }
    for (const branch of ownViews) {
      const item = branch.sync && syncNeed(branch.sync)
      if (!item) continue
      const on = own.length > 1 && branch.name ? ` on ${shortBranch(branch.name)}` : ''
      need(item.urgency, item.text + on)
    }
    if (git?.dirty && view.checkout === 'ok') need(URGENCY.dirty, 'uncommitted files')
    if (mrs.length === 0 && !lookupFailed) needMr(allMrs.some((mr) => mr.targetBranch !== input.releaseBranch) ? `no MR into ${input.releaseBranch}` : 'no MR', branches.find((branch) => branch.createMrUrl)?.createMrUrl)
    const drafts = mrs.filter((mr) => mr.state === 'open' && mr.draft)
    if (stage === 'code') for (const mr of drafts) need(URGENCY.draft, `!${mr.iid} is a draft`, mr)
  }
  for (const mr of mrs) {
    if (!mr.releaseCi) continue
    const { branch, status, url } = mr.releaseCi
    const link = url ? { url, linkText: 'Open pipeline' } : linkTo(mr)
    if (status in RELEASE_CI_BROKEN) needs.push({ repo: name, text: `${branch} ${RELEASE_CI_BROKEN[status]}`, urgency: URGENCY.ci, ...link })
    if (CI_RUNNING.has(status)) waiting.push({ repo: name, text: `${branch} CI ${status.replaceAll('_', ' ')}`, since: null, ...link })
  }
  for (const mr of mrs) {
    const keys = input.keys.findIn(mr.title)
    if (mr.state === 'open' && keys.length > 0 && !keys.includes(input.key)) {
      need(URGENCY.title, `!${mr.iid} title says ${keys[0]}`, mr)
    }
  }
  return { view, needs, waiting, openMrs: decidingMrs(mrs).filter((mr) => mr.state === 'open').length }
}

function nextStep(input: TicketInput, repos: RepoView[], needCount: number, openMrs: number): string {
  if (input.searchFailure !== null || repos.some((repo) => repo.stage === null)) return 'GitLab data incomplete'
  if (repos.length === 0) {
    return input.record.ignoreRepos.length > 0 ? 'Every repo is ignored' : 'No branch or MR matches this ticket'
  }
  // Until then the repo is on another branch, and has files of both.
  const merging = repos.find((repo) => repo.merge)
  if (merging) return `Finish the merge in ${merging.name}`
  if (needCount > 0) return `Fix ${plural(needCount, 'item')} below`
  const waiting = repos.filter((repo) => repo.stage === 'ci').length
  if (waiting > 0) return `Wait for CI in ${plural(waiting, 'repo')}`
  if (repos.every((repo) => repo.stage === 'merged')) {
    const after = repos.map(({ branches }) => branches.flatMap(({ mrs }) => mrs.flatMap(({ releaseCi }) => releaseCi?.status ?? [])))
    const running = after.filter((statuses) => statuses.some((status) => CI_RUNNING.has(status))).length
    if (running > 0) return `Wait for ${input.releaseBranch} CI in ${plural(running, 'repo')}`
    return after.every((statuses) => statuses.includes('success')) ? `All merged, and ${input.releaseBranch} CI passed` : 'All merged'
  }
  const notInDev = repos.filter(({ devMerge }) => devMerge && devMerge.targets.length > 0 && devMerge.missing > 0).length
  if (notInDev > 0) return `Merge ${plural(notInDev, 'repo')} to dev`
  const goal = `Get ${plural(openMrs, 'MR')} reviewed and merged`
  if (input.record.mergeOrder.length === 0) return `${goal}; merge order not set`
  const first = input.record.mergeOrder.find((name) =>
    repos.some((repo) => repo.name === name && repo.stage !== 'merged')
  )
  return first ? `${goal}, starting with ${first}` : goal
}

/** GitLab takes some seconds to make the pipeline of a merge. */
const NEW_PIPELINE_MS = 3 * 60_000
const expectPipeline = (now: number) => (mr: Mr): Mr =>
  mr.releaseCi?.status === 'none' && mr.mergedAt !== null && now - mr.mergedAt < NEW_PIPELINE_MS ? { ...mr, releaseCi: { ...mr.releaseCi, status: 'pending' } } : mr

export function buildTicket(given: TicketInput): TicketView {
  const input = { ...given, mrs: given.mrs.map(expectPipeline(given.now)) }
  const projects = new Set([
    ...input.repos.filter((repo) => repo.branches.length > 0).map((repo) => repo.project),
    ...input.mrs.map((mr) => mr.project)
  ])
  const built = [...projects].map((project) =>
    buildRepo(
      project,
      input.repos.find((repo) => repo.project === project),
      input.mrs.filter((mr) => mr.project === project),
      input
    )
  )
  const counted = built.filter(({ view }) => !view.ignored)
  const repos = counted.map(({ view }) => view)
  const known = repos.flatMap((repo) => repo.stage ?? [])
  const isComplete = input.searchFailure === null && known.length === repos.length
  const past = (stage: Stage) => known.filter((s) => STAGES.indexOf(s) > STAGES.indexOf(stage)).length
  const needs = counted.flatMap((repo) => repo.needs)
    .sort((a, b) => a.urgency - b.urgency || a.repo.localeCompare(b.repo))
  const openMrs = counted.reduce((sum, repo) => sum + repo.openMrs, 0)

  const isElsewhere = (repo: RepoView) => repo.checkout === 'other-branch' && repo.stage !== 'merged'
  // The least advanced first, after those whose stage is not known; of one stage, those on another branch first.
  const rank = (repo: RepoView) => (repo.ignored ? STAGES.length : repo.stage === null ? -1 : STAGES.indexOf(repo.stage))
  const byProgress = (a: RepoView, b: RepoView) =>
    rank(a) - rank(b) || Number(isElsewhere(b)) - Number(isElsewhere(a)) || a.name.localeCompare(b.name)
  const own = input.repos.flatMap((repo) => (repo.lastOwn ? { repo: repo.name, ...repo.lastOwn } : []))

  return {
    key: input.key,
    url: input.url,
    stage: isComplete && known.length > 0 ? leastAdvanced(known) : null,
    counts: {
      total: repos.length,
      code: past('code'),
      ci: past('ci'),
      merged: known.filter((stage) => stage === 'merged').length,
      unknown: repos.length - known.length
    },
    rightBranch: repos.filter((repo) => repo.checkout === 'ok').length,
    next: nextStep(input, repos, needs.length, openMrs),
    needs: needs.map(({ urgency, ...need }) => ({ ...need, isBroken: urgency <= URGENCY.conflict })),
    waiting: counted.flatMap((repo) => repo.waiting)
      .sort((a, b) => (a.since ?? input.now) - (b.since ?? input.now) || a.repo.localeCompare(b.repo)),
    repos: built.map(({ view }) => view).sort(byProgress),
    lastWork: own.sort((a, b) => b.at - a.at)[0] ?? null,
    record: input.record,
    problems: [
      ...input.problems,
      ...(input.searchFailure === null ? [] : [`GitLab: ${input.searchFailure}`]),
      ...built.flatMap(({ view }, i) => {
        const reason = input.projectFailures[[...projects][i]]
        return reason && reason !== input.searchFailure ? [`${view.name}: ${reason}`] : []
      }),
      ...input.record.mergeOrder
        .filter((name) => !built.some(({ view }) => view.name === name))
        .map((name) => `Merge order names "${name}", which is not in this ticket`)
    ],
    readAt: input.now
  }
}
