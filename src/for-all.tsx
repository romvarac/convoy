// Actions on every repo of a ticket: a list to confirm, then one repo after the other.
import { Button, Callout, plugin, read, Row, set, Spinner, Stack, Text, type Tone } from 'orca'
import { describePush, describeUnpushed, isElsewhere, shortBranch } from './describe'
import { countRepos, Panelled } from './parts'
import type { MergeAnswer, RepoView, TicketView } from './protocol'
import {
  bulkPlan, bulkProgress, bulkResults, changeOptions, expectCi, fetchRepos, isActing, load, selected, showsActions, type BulkKind, type BulkResults,
  type BulkTarget
} from './state'

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

const BULK = {
  switch: {
    request: 'repo.switch', doing: 'Switching', done: 'on this ticket', button: 'Switch',
    question: (repos: string) => `Switch ${repos} to this ticket?`,
    hint: 'Checks out the ticket branch in each. Merges and pushes nothing.',
    leftOutReason: 'they have uncommitted files or several ticket branches'
  },
  latest: {
    request: 'repo.getLatest', doing: 'Updating', done: 'have the latest', button: 'Update',
    question: (repos: string) => `Get latest in ${repos}?`,
    hint: 'Merges the release branch into the ticket branch of each. Pushes nothing. A repo with uncommitted files or a conflict stays as it is.',
    leftOutReason: 'they are not on a ticket branch'
  },
  push: {
    request: 'repo.push', doing: 'Pushing', done: 'pushed', button: 'Push',
    question: (repos: string) => `Push ${repos}?`,
    hint: 'Sends these ticket branches to GitLab. That usually starts CI where there is a merge request.',
    leftOutReason: 'GitLab has other commits'
  }
} as const

/** A repo can have several branches of the ticket, which are then told apart. */
const isOnePerRepo = (targets: { repo: string }[]) => new Set(targets.map(({ repo }) => repo)).size === targets.length
const labelOf = ({ repo, branch }: BulkTarget, targets: BulkTarget[]) => isOnePerRepo(targets) ? repo : `${repo} ${shortBranch(branch)}`
const countTargets = (targets: { repo: string }[]) => isOnePerRepo(targets) ? countRepos(targets.length) : plural(targets.length, 'branch', 'branches')

/** One after the other, so it is clear where it is, and a slow GitLab is not asked for everything at once. */
async function runForAll(key: string, kind: BulkKind, targets: BulkTarget[]): Promise<void> {
  if (read(isActing)) return
  set(isActing, true)
  set(bulkPlan, null)
  set(bulkResults, null)
  const items: BulkResults['items'] = []
  for (const [index, target] of targets.entries()) {
    const { repo, branch } = target
    const label = labelOf(target, targets)
    set(bulkProgress, `${BULK[kind].doing} ${index + 1} of ${targets.length}: ${label}`)
    try {
      const answer: MergeAnswer | { done: true } = await plugin.request(BULK[kind].request, { key, repo, branch }, changeOptions)
      items.push('message' in answer ? { repo, label, text: answer.message, isDone: !answer.hasConflict } : { repo, label, text: `On ${shortBranch(branch)}`, isDone: true })
    } catch (error) {
      items.push({ repo, label, text: (error as Error).message, isDone: false })
    }
  }
  set(bulkProgress, null)
  set(isActing, false)
  if (read(selected) !== key) return
  if (kind === 'push' && items.some(({ isDone }) => isDone)) expectCi()
  set(bulkResults, { kind, items })
  await load()
}

export function pushesOf(repo: RepoView) {
  // A merged branch may be gone from GitLab, and pushing would bring it back.
  if (repo.stage === 'merged') return []
  return repo.branches.flatMap(({ name, sync, isDev }) => (name === null || sync === null || isDev ? [] : [{ name, sync, ...describePush(sync) }]))
}

const isUnderWay = (repo: RepoView) => !repo.ignored && repo.stage !== 'merged'

export function planSwitch(view: TicketView) {
  const repos = view.repos.filter((repo) => isUnderWay(repo) && isElsewhere(repo))
  const targets = repos.flatMap(({ name: repo, dirty, branches }): BulkTarget[] => {
    const own = branches.flatMap(({ name, isDev }) => (name === null || isDev ? [] : [name]))
    // Of several, only the person knows which one is meant.
    return !dirty && own.length === 1 ? [{ repo, branch: own[0] }] : []
  })
  return { kind: 'switch' as const, targets, leftOut: leftOutOf(repos, targets) }
}

const leftOutOf = (repos: RepoView[], targets: BulkTarget[]) =>
  repos.map(({ name }) => name).filter((name) => !targets.some(({ repo }) => repo === name))

/** Repos that have a branch of the ticket checked out, and not a dev branch. */
export function planLatest(view: TicketView) {
  const repos = view.repos.filter(isUnderWay)
  const targets = repos.flatMap(({ name: repo, currentBranch, branches }): BulkTarget[] => {
    const current = branches.find(({ name, isDev }) => name !== null && name === currentBranch && !isDev)
    return current?.name ? [{ repo, branch: current.name }] : []
  })
  return { kind: 'latest' as const, targets, leftOut: leftOutOf(repos, targets) }
}

export function planPush(view: TicketView) {
  const pushes = view.repos.filter(isUnderWay).flatMap((repo) => pushesOf(repo).map((push) => ({ repo: repo.name, ...push })))
  return {
    kind: 'push' as const,
    targets: pushes.filter(({ canPush }) => canPush).map(({ repo, name, sync }): BulkTarget => ({ repo, branch: name, detail: describeUnpushed(sync) })),
    leftOut: pushes.filter(({ canPush, sync }) => !canPush && (sync.kind === 'fetch-needed' || sync.kind === 'counts' && sync.ahead > 0)).map(({ repo }) => repo)
  }
}

/** What can be done in every repo of the ticket. Only what has something to do is coloured. */
export function ActionList({ view }: { view: TicketView }) {
  const choose = (action: () => void) => () => { set(showsActions, false); action() }
  const ask = (plan: ReturnType<typeof planSwitch | typeof planLatest | typeof planPush>) => choose(() => { set(bulkResults, null); set(bulkPlan, plan) })
  const [switches, latest, pushes] = [planSwitch(view), planLatest(view), planPush(view)]
  const items: { text: string; tone: Tone; hint: string; isOff?: boolean; onPress: () => void }[] = [
    { text: 'Switch all', tone: 'warning', isOff: switches.targets.length === 0, onPress: ask(switches),
      hint: switches.targets.length === 0 ? 'Nothing to switch' : `${countRepos(switches.targets.length)} on another branch` },
    { text: 'Get latest for all', tone: 'success', isOff: latest.targets.length === 0, onPress: ask(latest),
      hint: latest.targets.length === 0 ? 'No repo is on this ticket' : `Merges the release branch in ${countRepos(latest.targets.length)}` },
    { text: 'Push all', tone: 'success', isOff: pushes.targets.length === 0, onPress: ask(pushes),
      hint: pushes.targets.length === 0 ? 'Nothing to push' : `${plural(pushes.targets.length, 'branch', 'branches')} to push` },
    { text: 'Fetch', tone: 'accent', onPress: choose(() => void fetchRepos(view.key)), hint: 'Reads what is new on GitLab' }
  ]
  return (
    <Panelled>
      <Stack gap="sm">
        {items.map(({ text, tone, hint, isOff = false, onPress }) => (
          <Row key={text} justify="between">
            <Button size="sm" variant={isOff ? 'outline' : 'solid'} tone={isOff ? undefined : tone} disabled={isOff} onPress={onPress}>{text}</Button>
            <Text size="xs" muted>{hint}</Text>
          </Row>
        ))}
      </Stack>
    </Panelled>
  )
}

export function ForAll({ ticketKey }: { ticketKey: string }) {
  const plan = read(bulkPlan)
  const progress = read(bulkProgress)
  const results = read(bulkResults)
  if (progress) return <Spinner label={progress} />
  if (plan) {
    const { kind, targets, leftOut } = plan
    const words = BULK[kind]
    return (
      <Callout tone="warning" title={words.question(countTargets(targets))}>
        <Stack gap="sm">
          <Text size="xs" muted>{words.hint}</Text>
          <Stack gap="none">
            {targets.map((target, index) => <Text key={index} size="xs">{labelOf(target, targets) + (target.detail ? `: ${target.detail}` : '')}</Text>)}
          </Stack>
          {leftOut.length > 0 ? <Text size="xs" muted>{`Left out, as ${words.leftOutReason}: ${leftOut.join(', ')}`}</Text> : null}
          <Row gap="sm">
            <Button size="sm" variant="solid" tone="accent" disabled={read(isActing)} onPress={() => runForAll(ticketKey, kind, targets)}>
              {`${words.button} ${countTargets(targets)}`}
            </Button>
            <Button size="sm" variant="ghost" onPress={() => set(bulkPlan, null)}>Cancel</Button>
          </Row>
        </Stack>
      </Callout>
    )
  }
  if (!results) return null
  const done = results.items.filter(({ isDone }) => isDone).length
  const isAll = done === results.items.length
  return (
    <Callout tone={isAll ? 'success' : 'warning'} title={`${done} of ${countTargets(results.items)} ${BULK[results.kind].done}`}>
      <Stack gap="xs">
        {results.items.map(({ label, text, isDone }, index) => <Text key={index} size="xs" tone={isDone ? undefined : 'danger'}>{`${label}: ${text}`}</Text>)}
        <Row><Button size="sm" variant="ghost" onPress={() => set(bulkResults, null)}>Close</Button></Row>
      </Stack>
    </Callout>
  )
}
