// One-line descriptions of a repo for the panel.
import type { BranchView, ChangedFile, MrView, RepoView } from './protocol'

const CI_WORDS: Record<string, string> = {
  success: 'CI passed', none: 'no CI', unknown: 'CI ?', canceled: 'CI cancelled'
}

export const shortBranch = (name: string) => name.slice(name.lastIndexOf('/') + 1)

const DAY_MS = 24 * 60 * 60 * 1000

function describeReview(review: MrView['review']): string[] {
  if (!review) return ['review ?']
  const { openComments, approved } = review
  const comments = openComments > 0 ? [`${openComments} open comment${openComments === 1 ? '' : 's'}`] : []
  return [...comments, ...(approved ? ['approved'] : [])]
}

function describeOpenMr(mr: MrView, now: number): string[] {
  const days = Math.floor((now - mr.createdAt) / DAY_MS)
  const ci = CI_WORDS[mr.ci] ?? `CI ${mr.ci.replaceAll('_', ' ')}`
  const conflict = { yes: ['conflict'], no: [], unknown: ['conflict ?'] }[mr.conflict]
  return [`!${mr.iid}${mr.draft ? ' draft' : ''}`, ci, ...conflict, ...describeReview(mr.review), ...(days > 0 ? [`open ${days}d`] : [])]
}

function describeSync(sync: BranchView['sync']): string[] {
  if (!sync) return []
  if (sync.kind === 'fetch-needed') return ['fetch needed']
  if (sync.kind === 'not-pushed') return ['not pushed']
  return [sync.behind > 0 && `pull ${sync.behind}`, sync.ahead > 0 && `push ${sync.ahead}`].filter((part) => part !== false)
}

/** `isUncertain`: GitLab could not be read, so a missing merge request proves nothing. */
export function describeBranch({ sync, mrs }: BranchView, now: number, isUncertain = false): string {
  const open = mrs.filter((mr) => mr.state === 'open').flatMap((mr) => describeOpenMr(mr, now))
  const merged = mrs.filter((mr) => mr.state === 'merged')
  const mergedText = merged.length > 0
    ? [`!${merged[0].iid} merged${merged.length > 1 ? `, ${merged.length - 1} more` : ''}`]
    : []
  const none = mrs.length === 0 ? [isUncertain ? 'MR ?' : 'no MR'] : []
  return [...describeSync(sync), ...open, ...mergedText, ...none].join(' · ')
}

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

export const describeLines = (added: number, removed: number) =>
  [added > 0 && `+${added}`, removed > 0 && `−${removed}`].filter(Boolean).join(' ')

export function describeFile({ kind, added, removed }: ChangedFile): string {
  const lines = added === null || removed === null ? 'binary' : describeLines(added, removed)
  return [kind === 'changed' ? '' : kind, lines].filter(Boolean).join(' · ')
}
