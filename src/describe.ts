// What the panel says about a repo, and in which colour: green is done, amber is not there yet, red is
// broken, and neutral asks for nothing. `accent` is only for a stage: some themes make it the loudest of all.
// The words say it all, so no colour is needed to understand them.
import type { Tone } from 'orca'
import type { BranchView, DevMerge, MrView, RepoView, Stage, Sync, TicketStatus } from './protocol'

export type Fact = { text: string; tone?: Tone }

const CI_FACTS: Record<string, Fact> = {
  success: { text: 'CI passed', tone: 'success' },
  failed: { text: 'CI failed', tone: 'danger' },
  canceled: { text: 'CI cancelled', tone: 'danger' },
  skipped: { text: 'CI skipped', tone: 'warning' },
  manual: { text: 'CI manual', tone: 'neutral' },
  none: { text: 'no CI' },
  unknown: { text: 'CI ?' }
}
const ciFact = (status: string): Fact => CI_FACTS[status] ?? { text: `CI ${status.replaceAll('_', ' ')}`, tone: 'warning' }

const CONFLICT_FACTS: Record<MrView['conflict'], Fact[]> = {
  yes: [{ text: 'conflict', tone: 'danger' }],
  no: [],
  unknown: [{ text: 'conflict ?' }]
}
export const CI_RUNNING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running'])

/** On an open merge request, on the dev branch, or on the release branch after a merge. */
export const isCiRunning = (repos: RepoView[]): boolean => repos.some(({ ignored, branches, devMerge }) => !ignored && (
  CI_RUNNING.has(devMerge?.pipeline?.status ?? '') || branches.some(({ mrs }) => mrs.some((mr) => CI_RUNNING.has(mr.releaseCi?.status ?? '') || mr.state === 'open' && CI_RUNNING.has(mr.ci)))))

export const RELEASE_CI_BROKEN: Record<string, string> = { failed: 'CI failed', canceled: 'CI cancelled' }
/** Its work is merged, but the pipeline after that still runs or did not pass. */
export const isReleaseOpen = ({ branches }: RepoView): boolean =>
  branches.some(({ mrs }) => mrs.some(({ releaseCi }) => releaseCi && (CI_RUNNING.has(releaseCi.status) || releaseCi.status in RELEASE_CI_BROKEN)))

const DAY_MS = 24 * 60 * 60 * 1000

const countCommits = (count: number) => `${count} commit${count === 1 ? '' : 's'}`

export const shortBranch = (name: string) => name.slice(name.lastIndexOf('/') + 1)

export function stageTone(stage: Stage | null): Tone {
  if (stage === null) return 'neutral'
  return stage === 'merged' ? 'success' : stage === 'open' ? 'accent' : 'warning'
}

export type Group = 'todo' | 'progress' | 'review' | 'done' | 'none'
export const GROUPS: Record<Group, { title: string; tone: Tone }> = {
  todo: { title: 'To do', tone: 'neutral' },
  progress: { title: 'In progress', tone: 'warning' },
  review: { title: 'In review', tone: 'accent' },
  done: { title: 'Done', tone: 'success' },
  none: { title: 'No status', tone: 'neutral' }
}
/** Teams put the part of the product first, as in "[Shop App] Pay by card". */
export function nameParts(text: string): { area: string | null; name: string } {
  const [, area = null, name = text] = /^\[([^\]]+)\]\s*(\S.*)$/.exec(text) ?? []
  // Names from branches are in small letters.
  return { area, name: name.charAt(0).toUpperCase() + name.slice(1) }
}

/** Jira itself only tells new, started and done apart, so for review the name decides. */
const REVIEW_NAME = /review/i

export function groupOf(status: TicketStatus | null): Group {
  if (status === null) return 'none'
  if (status.stage !== 'started') return status.stage === 'new' ? 'todo' : 'done'
  return REVIEW_NAME.test(status.name) ? 'review' : 'progress'
}

/** The colour of the most urgent fact; none when nothing is broken or left to do. */
export const worstTone = (facts: Fact[]): Tone | undefined =>
  (['danger', 'warning'] as const).find((tone) => facts.some((fact) => fact.tone === tone))

function reviewFacts(review: MrView['review']): Fact[] {
  if (!review) return [{ text: 'review ?' }]
  const { openComments, approved } = review
  const facts: Fact[] = []
  if (openComments > 0) facts.push({ text: `${openComments} open comment${openComments === 1 ? '' : 's'}`, tone: 'warning' })
  if (approved) facts.push({ text: 'approved', tone: 'success' })
  return facts
}

function openMrFacts(mr: MrView, now: number): Fact[] {
  const days = Math.floor((now - mr.createdAt) / DAY_MS)
  return [
    { text: `!${mr.iid}${mr.draft ? ' draft' : ''}${mr.into === null ? '' : ` into ${shortBranch(mr.into)}`}` },
    ciFact(mr.ci),
    ...CONFLICT_FACTS[mr.conflict],
    ...reviewFacts(mr.review),
    ...(days > 0 ? [{ text: `open ${days}d` }] : [])
  ]
}

function syncFacts(sync: BranchView['sync']): Fact[] {
  if (!sync) return []
  if (sync.kind === 'fetch-needed') return [{ text: 'fetch needed', tone: 'warning' }]
  if (sync.kind === 'not-pushed') return [{ text: 'not pushed', tone: 'warning' }]
  const facts: Fact[] = []
  if (sync.behind > 0) facts.push({ text: `pull ${sync.behind}`, tone: 'warning' })
  if (sync.ahead > 0) facts.push({ text: `push ${sync.ahead}`, tone: 'warning' })
  return facts
}

/** `isUncertain`: GitLab could not be read, so a missing merge request proves nothing. */
export function branchFacts({ sync, mrs, isDev, behindRelease }: BranchView, now: number, isUncertain = false): Fact[] {
  const late: Fact[] = behindRelease ? [{ text: `${countCommits(behindRelease.commits)} behind ${behindRelease.name}`, tone: 'neutral' }] : []
  const facts = [...syncFacts(sync), ...late, ...mrs.filter((mr) => mr.state === 'open').flatMap((mr) => openMrFacts(mr, now))]
  const merged = mrs.filter((mr) => mr.state === 'merged')
  if (merged.length > 0) {
    const more = merged.length > 1 ? `, ${merged.length - 1} more` : ''
    facts.push({ text: `!${merged[0].iid} merged${more}`, tone: 'success' })
    const releaseCi = merged.find((mr) => mr.releaseCi)?.releaseCi
    if (releaseCi) facts.push(pipelineFact(releaseCi.status, releaseCi.branch))
  }
  if (mrs.length === 0 && !isDev) facts.push(isUncertain ? { text: 'MR ?' } : { text: 'no MR', tone: 'warning' })
  return facts
}

/** As of the last fetch. */
export function devFact({ targets: [dev], missing }: DevMerge): Fact {
  const name = shortBranch(dev.name)
  if (missing === 0) return { text: `in ${name}`, tone: 'success' }
  return { text: `${countCommits(missing)} not in ${name}`, tone: 'warning' }
}

/** Of the dev or release branch, so it is not mixed up with that of the merge request. */
export function pipelineFact(status: string, of = 'dev'): Fact {
  const fact = ciFact(status)
  return { ...fact, text: status === 'none' ? `no ${of} CI` : `${of} ${fact.text}` }
}

export const describeUnpushed = (sync: Sync) => sync.kind === 'counts' ? countCommits(sync.ahead) : 'new branch'

/** The push button's text, which gives the reason when it cannot be pressed. */
export function describePush(sync: Sync): { text: string; canPush: boolean } {
  if (sync.kind === 'not-pushed') return { text: 'Push', canPush: true }
  if (sync.kind === 'fetch-needed') return { text: 'Push: fetch first', canPush: false }
  if (sync.ahead === 0) return { text: 'Nothing to push', canPush: false }
  if (sync.behind > 0) return { text: 'Push: GitLab has other commits', canPush: false }
  return { text: `Push ${countCommits(sync.ahead)}`, canPush: true }
}

export const isElsewhere = (repo: RepoView) => repo.checkout === 'other-branch' && repo.stage !== 'merged'

export function describeCheckout(repo: RepoView): string | null {
  switch (repo.checkout) {
    case 'ok':
      return null
    case 'other-branch':
      return `on ${repo.currentBranch ? shortBranch(repo.currentBranch) : 'no branch'}`
    case 'no-local-branch':
      return 'no local branch'
    case 'not-cloned':
      return 'not cloned'
  }
}
