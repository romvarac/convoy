// One-line descriptions of a repo for the panel.
import type { BranchView, MrView, RepoView } from './protocol'

const CI_WORDS: Record<string, string> = {
  success: 'CI passed', none: 'no CI', unknown: 'CI ?', canceled: 'CI cancelled'
}

export const shortBranch = (name: string) => name.slice(name.lastIndexOf('/') + 1)

function describeOpenMr(mr: MrView): string[] {
  const ci = CI_WORDS[mr.ci] ?? `CI ${mr.ci.replaceAll('_', ' ')}`
  const conflict = { yes: ['conflict'], no: [], unknown: ['conflict ?'] }[mr.conflict]
  return [`!${mr.iid}${mr.draft ? ' draft' : ''}`, ci, ...conflict]
}

function describeSync(sync: BranchView['sync']): string[] {
  if (!sync) return []
  if (sync.kind === 'fetch-needed') return ['fetch needed']
  if (sync.kind === 'not-pushed') return ['not pushed']
  return [sync.behind > 0 && `pull ${sync.behind}`, sync.ahead > 0 && `push ${sync.ahead}`].filter((part) => part !== false)
}

/** `isUncertain`: GitLab could not be read, so a missing merge request proves nothing. */
export function describeBranch({ sync, mrs }: BranchView, isUncertain = false): string {
  const open = mrs.filter((mr) => mr.state === 'open').flatMap(describeOpenMr)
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
