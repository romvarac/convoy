import {
  atom, Box, Button, Callout, Checkbox, CodeView, Collapsible, EmptyState, Grid, Heading, host, IconButton, List,
  ListItem, on, plugin, Progress, read, RelativeTime, Row, set, settings, shell, Spinner, Stack, Text, Textarea, type OrcaNode,
  type PanelContext, type Tone
} from 'orca'
import { branchFacts, describeCheckout, describePush, describeUnpushed, devFact, pipelineFact, shortBranch, stageTone, worstTone, type Fact } from './describe'
import { parseConfig, settingProblems, type SettingProblem } from './config'
import { ticketKeys } from './keys'
import { MergeCard, resetMergeStep } from './merge'
import { LISTED_WEEKS, type BranchChanges, type BranchView, type DevMerge, type MergeAnswer, type MergeView, type NeedView, type RepoView, type Stage, type TicketListItem, type TicketRecord, type TicketView, type WaitView } from './protocol'

// A few dozen repos and their merge requests take some seconds; a slow GitLab can take far longer.
const REQUEST_TIMEOUT_MS = 90_000
// The longest Orca allows.
const FETCH_TIMEOUT_MS = 120_000
const STAGE_NAMES: Record<Stage, string> = { code: 'Code', ci: 'CI', open: 'MR open', merged: 'Merged' }

const BULK = {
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

/** The open ticket; null shows the list. */
const selected = atom<string | null>(null)
const ticket = atom<TicketView | null>(null)
const list = atom<{ tickets: TicketListItem[]; olderCount: number; doneCount: number; problems: string[] } | null>(null)
const isLoading = atom(false)
const isFetching = atom(false)
const fetchProblems = atom<string[]>([])
/** The repo whose changes are shown, one at a time; what is below belongs to it. */
const openRepo = atom<string | null>(null)
const changes = atom<BranchChanges[] | null>(null)
const openFile = atom<{ branch: string; path: string } | null>(null)
const diff = atom<{ diff: string; isCut: boolean } | null>(null)
const repoFailure = atom<string | null>(null)
/** What the last action did. */
const repoNotice = atom<string | null>(null)
/** The dev branch that a second press merges into and pushes. */
const devToConfirm = atom<string | null>(null)
/** A merge that stopped at conflicts; `dev` is null for getting the latest. */
type Conflict = { branch: string; dev: string | null }
const conflictFound = atom<(Conflict & { message: string }) | null>(null)
const showsAllDev = atom(false)
/** An action is changing files, so no other may start. */
const isActing = atom(false)
type BulkKind = 'latest' | 'push'
type BulkTarget = { repo: string; branch: string; detail?: string }
type BulkResults = { kind: BulkKind; items: { repo: string; text: string; isDone: boolean }[] }
/** The repos that a second press acts on, and those it leaves out. */
const bulkPlan = atom<{ kind: BulkKind; targets: BulkTarget[]; leftOut: string[] } | null>(null)
const bulkProgress = atom<string | null>(null)
const bulkResults = atom<BulkResults | null>(null)
const failure = atom<string | null>(null)
/** Settings to fill in before anything can be read. */
const missing = atom<SettingProblem[]>([])
/** Null until edited, so the saved order shows. */
const orderDraft = atom<string | null>(null)

/** Only the newest load may draw: a slow answer must not replace what was opened after it. */
let latestLoad = 0
let followedKey: string | null = null
let keys = ticketKeys([])

async function load(): Promise<void> {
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
      if (read(openRepo) !== null) void loadChanges()
    }
  } catch (error) {
    if (mine === latestLoad) set(failure, (error as Error).message)
  } finally {
    if (mine === latestLoad) set(isLoading, false)
  }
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

function toggleRepo(name: string, hasBranch: boolean): Promise<void> | void {
  if (read(openRepo) === name) return showRepo(null)
  showRepo(name)
  if (hasBranch) return loadChanges()
}

function showFile(branch: string, path: string): Promise<void> {
  const input = { key: read(selected) ?? '', repo: read(openRepo) ?? '', branch, path }
  set(openFile, { branch, path })
  set(diff, null)
  return askRepo(() => plugin.request('repo.diff', input), (answer) => set(diff, answer))
}

/** Runs an action on the open repo; `isChange`: it alters the repo, so everything is read again. */
async function act(action: () => Promise<MergeAnswer | { done: true }>, isChange: boolean, conflict: Conflict | null = null): Promise<void> {
  if (read(isActing)) return
  set(isActing, true)
  set(repoNotice, null)
  set(devToConfirm, null)
  set(conflictFound, null)
  let isDone = false
  // Noted here, as the answer is not shown when the repo was closed meanwhile.
  await askRepo(async () => {
    const answer = await action()
    isDone = true
    return answer
  }, (answer) => {
    if (!('message' in answer)) return
    if (answer.hasConflict && conflict) set(conflictFound, { ...conflict, message: answer.message })
    else set(repoNotice, answer.message)
  })
  set(isActing, false)
  if (isDone && isChange) await load()
}

const changeOptions = { timeoutMs: FETCH_TIMEOUT_MS }
/** Opens the repo first, as a refusal is shown inside it. */
const switchTo = (key: string, repo: string, branch: string) => {
  if (read(openRepo) !== repo) showRepo(repo)
  return act(() => plugin.request('repo.switch', { key, repo, branch }, changeOptions), true)
}
const pull = (key: string, repo: string, branch: string) =>
  act(() => plugin.request('repo.pull', { key, repo, branch }, changeOptions), true)

const push = (key: string, repo: string, branch: string) =>
  act(() => plugin.request('repo.push', { key, repo, branch }, changeOptions), true)
const getLatest = (key: string, repo: string, branch: string) =>
  act(() => plugin.request('repo.getLatest', { key, repo, branch }, changeOptions), true, { branch, dev: null })
const mergeToDev = (key: string, repo: string, branch: string, dev: string) =>
  act(() => plugin.request('repo.mergeToDev', { key, repo, branch, dev }, changeOptions), true, { branch, dev })
/** Opens the repo first, as the answer is shown inside it. */
const actIn = (repo: string, action: Parameters<typeof act>[0], isChange: boolean) => {
  if (read(openRepo) !== repo) showRepo(repo)
  return act(action, isChange)
}
const resolveConflict = (key: string, repo: string, { branch, dev }: Conflict) =>
  act(() => plugin.request('repo.resolve', { key, repo, branch, dev }, changeOptions), true)
const finishMerge = (key: string, repo: string, { branch, into }: MergeView) =>
  actIn(repo, () => plugin.request('repo.finishMerge', { key, repo, branch, into }, changeOptions), true)
const cancelMerge = (key: string, repo: string, { branch, into }: MergeView) =>
  actIn(repo, () => plugin.request('repo.cancelMerge', { key, repo, branch, into }, changeOptions), true)

function open(key: string | null): Promise<void> {
  set(selected, key)
  set(ticket, null)
  set(fetchProblems, [])
  set(bulkPlan, null)
  set(bulkResults, null)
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
  if (read(selected) !== null) return load()
  followedKey = null
  const context = await host.call('workspace.readContext')
  if (!follow(context?.branch) && read(selected) === null) await load()
}

const restart = () => start().catch((error: Error) => set(failure, error.message))

export function setup(ctx: PanelContext): void {
  void restart()
  ctx.subscriptions.push(settings.onDidChange(() => void restart()))
  ctx.subscriptions.push(on('workspace.changed', ({ context }) => void follow(context?.branch)))
}

/** One after the other, so it is clear where it is, and a slow GitLab is not asked for everything at once. */
async function runForAll(key: string, kind: BulkKind, targets: BulkTarget[]): Promise<void> {
  if (read(isActing)) return
  set(isActing, true)
  set(bulkPlan, null)
  set(bulkResults, null)
  const items: BulkResults['items'] = []
  for (const [index, { repo, branch }] of targets.entries()) {
    set(bulkProgress, `${BULK[kind].doing} ${index + 1} of ${targets.length}: ${repo}`)
    try {
      const answer: MergeAnswer = await plugin.request(BULK[kind].request, { key, repo, branch }, changeOptions)
      items.push({ repo, text: answer.message, isDone: !answer.hasConflict })
    } catch (error) {
      items.push({ repo, text: (error as Error).message, isDone: false })
    }
  }
  set(bulkProgress, null)
  set(isActing, false)
  if (read(selected) !== key) return
  set(bulkResults, { kind, items })
  await load()
}

async function fetchRepos(key: string): Promise<void> {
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
  }
}

async function saveRecord(change: Partial<TicketRecord>): Promise<boolean> {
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

async function saveOrder(): Promise<void> {
  const mergeOrder = (read(orderDraft) ?? '').split('\n').map((line) => line.trim()).filter(Boolean)
  if (await saveRecord({ mergeOrder })) set(orderDraft, null)
}

/** Coloured facts stand out as badges; the rest stays quiet. */
/** Orca's own badge shows its colour only as a small dot. */
function Chip({ tone, children }: { tone: Tone; children: OrcaNode }) {
  const isPlain = tone === 'neutral'
  return (
    <Box background={isPlain ? 'muted' : tone} border={isPlain ? true : tone} radius="full" paddingX="sm" shrink={false}>
      <Text size="xs" weight="medium" tone={isPlain ? undefined : tone}>{children}</Text>
    </Box>
  )
}

function Facts({ facts }: { facts: Fact[] }) {
  return (
    <Box direction="row" gap="xs" wrap align="center">
      {facts.map(({ text, tone }) => tone ? <Chip key={text} tone={tone}>{text}</Chip> : <Text key={text} size="xs" muted>{text}</Text>)}
    </Box>
  )
}

function Lines({ added, removed }: { added: number; removed: number }) {
  return (
    <Row gap="xs">
      {added > 0 ? <Text size="xs" tone="success">{`+${added}`}</Text> : null}
      {removed > 0 ? <Text size="xs" tone="danger">{`−${removed}`}</Text> : null}
    </Row>
  )
}

/** A block set apart by a coloured edge. */
function Panelled({ tone, children }: { tone?: Tone; children: OrcaNode }) {
  return <Box border={tone ?? true} radius="md" padding="sm" background="card">{children}</Box>
}

function SectionTitle({ text, count, tone }: { text: string; count: number; tone: Tone }) {
  return <Row gap="sm"><Heading level={3}>{text}</Heading><Chip tone={tone}>{String(count)}</Chip></Row>
}

function Problems({ items, title = 'Some data is missing' }: { items: string[]; title?: string }) {
  if (items.length === 0) return null
  return (
    <Callout tone="warning" title={title}>
      <Stack gap="xs">{items.map((item) => <Text key={item} size="xs">{item}</Text>)}</Stack>
    </Callout>
  )
}

function Setup({ problems }: { problems: SettingProblem[] }) {
  return (
    <Callout tone="accent" title="Set up Convoy">
      <Stack gap="sm">
        <Text size="xs">Open Settings → Plugins → Convoy and fill in:</Text>
        {problems.map(({ title, hint }) => (
          <Stack key={title} gap="none"><Text weight="medium">{title}</Text><Text size="xs" muted>{hint}</Text></Stack>
        ))}
        <Text size="xs" muted>Check the GitLab host and release branch there too.</Text>
      </Stack>
    </Callout>
  )
}

function TicketList() {
  const value = read(list)
  if (!value) return null
  const { olderCount, doneCount } = value
  const older = `${olderCount} older ${olderCount === 1 ? 'ticket' : 'tickets'}, with no commit in ${LISTED_WEEKS} weeks, ${olderCount === 1 ? 'is' : 'are'} not shown.`
  const done = `${doneCount} ${doneCount === 1 ? 'ticket is' : 'tickets are'} finished in Jira and not shown.`
  const leftOut = [...(doneCount > 0 ? [done] : []), ...(olderCount > 0 ? [older] : [])]
  if (value.tickets.length === 0) {
    return (
      <Stack>
        <Problems items={value.problems} />
        {leftOut.length > 0
          ? <EmptyState title={doneCount > 0 ? 'No open tickets' : 'No recent tickets'} description={leftOut.join(' ')} />
          : <EmptyState title="No ticket branches" description="No local branch name has one of your ticket prefixes." />}
      </Stack>
    )
  }
  return (
    <Stack gap="sm">
      <Problems items={value.problems} />
      <List label="Tickets">
        {value.tickets.map((item) => (
          <ListItem key={item.key} title={item.name ? `${item.key} · ${item.name}` : item.key} onPress={() => open(item.key)}
            description={`${item.repoCount} ${item.repoCount === 1 ? 'repo' : 'repos'} · ${item.latestRepo}`}>
            <Row gap="xs">
              <Text size="xs" muted><RelativeTime at={item.lastCommitAt} format="short" /></Text>
              {item.status ? <Chip tone={item.status.stage === 'started' ? 'warning' : 'neutral'}>{item.status.name}</Chip>
                : item.stalled ? <Chip tone="warning">stalled</Chip> : null}
            </Row>
          </ListItem>
        ))}
      </List>
      {leftOut.map((text) => <Text key={text} size="xs" muted>{text}</Text>)}
    </Stack>
  )
}

function Count({ label, value, view }: { label: string; value: number; view: TicketView }) {
  const { total, unknown } = view.counts
  return (
    <Stack gap="xs">
      <Progress label={label} labelHidden value={total === 0 ? 0 : (value / total) * 100} />
      <Row justify="between"><Text size="xs">{label}</Text><Text size="xs" weight="medium" tone={total > 0 && value === total ? 'success' : undefined}>{`${value}/${total}${unknown > 0 ? ' ?' : ''}`}</Text></Row>
    </Stack>
  )
}

function Wait({ wait }: { wait: WaitView }) {
  return (
    <Row justify="between">
      <Stack gap="none">
        <Text weight="medium">{wait.repo}</Text>
        <Text size="xs" muted>{wait.text}{wait.since === null ? null : <>, MR opened <RelativeTime at={wait.since} /></>}</Text>
      </Stack>
      <Button variant="ghost" size="sm" onPress={() => shell.openExternal(wait.url)}>{wait.linkText}</Button>
    </Row>
  )
}

function Need({ need }: { need: NeedView }) {
  return (
    <Row justify="between">
      <Stack gap="xs">
        <Text weight="medium">{need.repo}</Text>
        <Row><Chip tone={need.isBroken ? 'danger' : 'warning'}>{need.text}</Chip></Row>
      </Stack>
      <Button variant="outline" size="sm" onPress={() => shell.openExternal(need.url)}>{need.linkText}</Button>
    </Row>
  )
}

function Diff({ repo, branch, path }: { repo: RepoView; branch: string; path: string }) {
  const value = read(diff)
  return (
    <Stack gap="xs">
      <Row justify="between">
        <Button size="sm" variant="ghost" onPress={() => { set(openFile, null); set(repoFailure, null) }}>All files</Button>
        {repo.currentBranch === branch ? (
          <Button size="sm" variant="outline" onPress={() => act(() => plugin.request('repo.openFile', { repo: repo.name, path }), false)}>Open file</Button>
        ) : null}
      </Row>
      <Text size="xs" weight="medium">{path}</Text>
      {value ? <CodeView code={value.diff} language="diff" label={path} maxHeight="lg" /> : null}
      {value?.isCut ? <Text size="xs" muted>This diff is too long to show whole. Open the MR for the rest.</Text> : null}
    </Stack>
  )
}

function Changes({ value, isNamed }: { value: BranchChanges; isNamed: boolean }) {
  const { branch, files, fileCount, added, removed } = value
  return (
    <Stack gap="xs">
      {isNamed ? <Text size="xs" weight="medium">{shortBranch(branch)}</Text> : null}
      <Row gap="xs">
        <Text size="xs" muted>{fileCount === 0 ? 'No changes to release' : `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`}</Text>
        <Lines added={added} removed={removed} />
      </Row>
      {files.length > 0 ? (
        <List label={`Changed files on ${shortBranch(branch)}`}>
          {files.map((file) => (
            <ListItem key={file.path} title={file.path} onPress={() => showFile(branch, file.path)}>
              <Row gap="xs">
                {file.kind === 'changed' ? null : <Chip tone={file.kind === 'new' ? 'success' : 'danger'}>{file.kind}</Chip>}
                {file.added === null || file.removed === null
                  ? <Text size="xs" muted>binary</Text>
                  : <Lines added={file.added} removed={file.removed} />}
              </Row>
            </ListItem>
          ))}
        </List>
      ) : null}
      {fileCount > files.length ? <Text size="xs" muted>{`${fileCount - files.length} more files are not shown.`}</Text> : null}
    </Stack>
  )
}

const isElsewhere = (repo: RepoView) => repo.checkout === 'other-branch' && repo.stage !== 'merged'

function SwitchButtons({ repo, ticketKey }: { repo: RepoView; ticketKey: string }) {
  if (repo.stage === 'merged') return null
  const names = repo.branches.flatMap(({ name }) => name ?? [])
  return names.filter((name) => name !== repo.currentBranch).map((name) => (
    <Button key={name} size="sm" variant="solid" tone="accent" disabled={read(isActing)} onPress={() => switchTo(ticketKey, repo.name, name)}>
      {names.length > 1 ? `Switch to ${shortBranch(name)}` : 'Switch to ticket branch'}
    </Button>
  ))
}

function pushesOf(repo: RepoView) {
  // A merged branch may be gone from GitLab, and pushing would bring it back.
  if (repo.stage === 'merged') return []
  return repo.branches.flatMap(({ name, sync, isDev }) => (name === null || sync === null || isDev ? [] : [{ name, sync, ...describePush(sync) }]))
}

function RepoActions({ repo, ticketKey }: { repo: RepoView; ticketKey: string }) {
  const isBusy = read(isActing)
  const current = repo.branches.find(({ name }) => name !== null && name === repo.currentBranch)
  const sync = current?.sync
  const targets = repo.devMerge?.targets ?? []
  const pipelineUrl = repo.devMerge?.pipeline?.url
  const pushes = pushesOf(repo)
  const pushable = pushes.filter(({ canPush }) => canPush)
  const shownDev = read(showsAllDev) ? targets : targets.slice(0, 1)
  const canPull = sync?.kind === 'fetch-needed' || (sync?.kind === 'counts' && sync.behind > 0 && sync.ahead === 0)
  return (
    <>
      {isElsewhere(repo) ? null : <SwitchButtons repo={repo} ticketKey={ticketKey} />}
      {current?.name && canPull ? (
        <Button size="sm" variant="solid" tone="accent" disabled={isBusy} onPress={() => pull(ticketKey, repo.name, current.name ?? '')}>Pull</Button>
      ) : null}
      {current?.name && repo.stage !== 'merged' ? (
        <Button size="sm" variant="outline" disabled={isBusy} tooltip="Merge the release branch into this one"
          onPress={() => getLatest(ticketKey, repo.name, current.name ?? '')}>Get latest</Button>
      ) : null}
      {pushable.map(({ name, text }) => (
        <Button key={`push-${name}`} size="sm" variant="solid" tone="accent" disabled={isBusy} onPress={() => push(ticketKey, repo.name, name)}>
          {pushable.length > 1 ? `${text}: ${shortBranch(name)}` : text}
        </Button>
      ))}
      {pushable.length === 0 && pushes.length > 0 ? <Button size="sm" variant="outline" disabled>{pushes[0].text}</Button> : null}
      {shownDev.map(({ name }) => (
        <Button key={name} size="sm" variant="outline" disabled={isBusy} onPress={() => set(devToConfirm, name)}>
          {`Merge to ${shortBranch(name)}`}
        </Button>
      ))}
      {shownDev.length < targets.length ? (
        <Button size="sm" variant="ghost" onPress={() => set(showsAllDev, true)}>Other dev branches</Button>
      ) : null}
      {pipelineUrl ? <Button size="sm" variant="ghost" onPress={() => shell.openExternal(pipelineUrl)}>Open dev CI</Button> : null}
      {repo.checkout === 'not-cloned' ? null : (
        <Button size="sm" variant="outline" icon="terminal" disabled={isBusy}
          onPress={() => act(() => plugin.request('repo.openTerminal', { repo: repo.name }), false)}>Terminal</Button>
      )}
    </>
  )
}

function ConfirmDev({ repo, ticketKey }: { repo: RepoView; ticketKey: string }) {
  const chosen = read(devToConfirm)
  const dev = repo.devMerge?.targets.find(({ name }) => name === chosen)
  if (!repo.devMerge || !dev) return null
  const { branch } = repo.devMerge
  return (
    <Callout tone="warning" title={`Push to ${shortBranch(dev.name)}?`}>
      <Stack gap="sm">
        <Text size="xs">{`Merges ${shortBranch(branch)}, as GitLab has it, into ${dev.name} and pushes that. Your files stay as they are.`}</Text>
        <Text size="xs" muted>Last commit there: <RelativeTime at={dev.lastCommitAt} /></Text>
        <Row gap="sm">
          <Button size="sm" variant="solid" tone="accent" onPress={() => mergeToDev(ticketKey, repo.name, branch, dev.name)}>Merge and push</Button>
          <Button size="sm" variant="ghost" onPress={() => set(devToConfirm, null)}>Cancel</Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function RepoDetails({ repo, hasBranch, ticketKey }: { repo: RepoView; hasBranch: boolean; ticketKey: string }) {
  const value = read(changes)
  const file = read(openFile)
  const error = read(repoFailure)
  const notice = read(repoNotice)
  const conflict = read(conflictFound)
  const openMrs = repo.branches.flatMap((branch) => branch.mrs).filter((mr) => mr.state === 'open')
  const newMrs = repo.branches.flatMap(({ name, createMrUrl }) => (createMrUrl ? [{ name, url: createMrUrl }] : []))
  const isWaiting = hasBranch && !error && (file ? read(diff) === null : value === null)
  return (
    <Box paddingY="sm">
      <Stack gap="sm">
        <Box direction="row" gap="sm" wrap align="center">
          {openMrs.map(({ iid, url }) => (
            <Button key={`repo-mr-${iid}`} size="sm" variant="outline" onPress={() => shell.openExternal(url)}>{`Open !${iid}`}</Button>
          ))}
          {newMrs.map(({ name, url }) => (
            <Button key={`repo-new-mr-${name}`} size="sm" variant="solid" tone="accent" onPress={() => shell.openExternal(url)}>
              {newMrs.length > 1 && name ? `Create MR for ${shortBranch(name)}` : 'Create MR'}
            </Button>
          ))}
          {repo.merge ? null : <RepoActions repo={repo} ticketKey={ticketKey} />}
        </Box>
        <ConfirmDev repo={repo} ticketKey={ticketKey} />
        {read(isActing) ? <Spinner label="Working" /> : null}
        {notice ? <Text size="xs" tone="success">{notice}</Text> : null}
        {error ? <Text size="xs" tone="danger">{error}</Text> : null}
        {conflict ? (
          <Stack gap="xs">
            <Text size="xs" tone="danger">{conflict.message}</Text>
            <Row><Button size="sm" variant="solid" tone="accent" disabled={read(isActing)} onPress={() => resolveConflict(ticketKey, repo.name, conflict)}>Resolve in editor</Button></Row>
          </Stack>
        ) : null}
        {isWaiting ? <Spinner label="Reading changes" /> : null}
        {hasBranch ? null : <Text size="xs" muted>No local branch, so there are no changes to show.</Text>}
        {file ? <Diff repo={repo} branch={file.branch} path={file.path} /> : value?.map((item) => <Changes key={item.branch} value={item} isNamed={value.length > 1} />)}
      </Stack>
    </Box>
  )
}

const countRepos = (count: number) => `${count} ${count === 1 ? 'repo' : 'repos'}`
const isUnderWay = (repo: RepoView) => !repo.ignored && repo.stage !== 'merged'

/** Repos that have a branch of the ticket checked out, and not a dev branch. */
function planLatest(view: TicketView) {
  const repos = view.repos.filter(isUnderWay)
  const targets = repos.flatMap(({ name: repo, currentBranch, branches }): BulkTarget[] => {
    const current = branches.find(({ name, isDev }) => name !== null && name === currentBranch && !isDev)
    return current?.name ? [{ repo, branch: current.name }] : []
  })
  const leftOut = repos.map(({ name }) => name).filter((name) => !targets.some(({ repo }) => repo === name))
  return { kind: 'latest' as const, targets, leftOut }
}

function planPush(view: TicketView) {
  const pushes = view.repos.filter(isUnderWay).flatMap((repo) => pushesOf(repo).map((push) => ({ repo: repo.name, ...push })))
  return {
    kind: 'push' as const,
    targets: pushes.filter(({ canPush }) => canPush).map(({ repo, name, sync }): BulkTarget => ({ repo, branch: name, detail: describeUnpushed(sync) })),
    leftOut: pushes.filter(({ canPush, sync }) => !canPush && (sync.kind === 'fetch-needed' || sync.kind === 'counts' && sync.ahead > 0)).map(({ repo }) => repo)
  }
}

const devFacts = (merge: DevMerge): Fact[] => [devFact(merge), ...(merge.pipeline ? [pipelineFact(merge.pipeline.status)] : [])]

function Repo({ repo, now, ticketKey }: { repo: RepoView; now: number; ticketKey: string }) {
  const { merge } = repo
  const checkout = describeCheckout(repo)
  const isWrong = isElsewhere(repo)
  const isOpen = read(openRepo) === repo.name
  const hasBranch = repo.branches.some((branch) => branch.name !== null)
  const factsOf = (branch: BranchView) =>
    [...branchFacts(branch, now, repo.stage === null), ...(repo.devMerge?.branch === branch.name ? devFacts(repo.devMerge) : [])]
  const urgent = worstTone(repo.branches.flatMap(factsOf)) ?? (isWrong || merge ? 'warning' : repo.stage === 'merged' ? 'success' : undefined)
  return (
    <Panelled tone={(repo.ignored ? undefined : urgent) ?? (isOpen ? 'accent' : undefined)}>
      <Stack gap="xs">
        <Row justify="between">
          <Button size="sm" variant="ghost" icon={isOpen ? 'collapse' : 'expand'} onPress={() => toggleRepo(repo.name, hasBranch)}>
            {repo.name}{repo.ignored ? ' (ignored)' : ''}
          </Button>
          <Chip tone={stageTone(repo.stage)}>{repo.stage ? STAGE_NAMES[repo.stage] : 'Stage ?'}</Chip>
        </Row>
        <Row gap="xs">
          {checkout ? isWrong ? <Chip tone="warning">{checkout}</Chip> : <Text size="xs" muted>{checkout}</Text> : null}
          {repo.lastCommitAt === null ? null : (
            <Text size="xs" muted><RelativeTime at={repo.lastCommitAt} format="short" />{repo.lastCommitUncertain ? ' ?' : ''}</Text>
          )}
          {repo.stalled ? <Chip tone="warning">stalled</Chip> : null}
        </Row>
        {repo.branches.map((branch) => (
          <Stack key={branch.name ?? ''} gap="xs">
            {branch.name === null ? null : branch.name === repo.currentBranch
              ? <Row><Chip tone="success">{shortBranch(branch.name)}</Chip></Row>
              : <Text size="xs" weight="medium">{shortBranch(branch.name)}</Text>}
            <Facts facts={factsOf(branch)} />
          </Stack>
        ))}
        {merge ? (
          <MergeCard merge={merge} isBusy={read(isActing)} onRefresh={() => load()}
            onOpen={() => actIn(repo.name, () => plugin.request('repo.openEditor', { repo: repo.name }), false)}
            onFinish={() => finishMerge(ticketKey, repo.name, merge)} onCancel={() => cancelMerge(ticketKey, repo.name, merge)} />
        ) : null}
        {isWrong && (!merge || merge.isCommitted) ? (
          <Box direction="row" gap="sm" wrap><SwitchButtons repo={repo} ticketKey={ticketKey} /></Box>
        ) : null}
        {isOpen ? <RepoDetails repo={repo} hasBranch={hasBranch} ticketKey={ticketKey} /> : null}
      </Stack>
    </Panelled>
  )
}

function MergeOrder({ view }: { view: TicketView }) {
  if (view.record.mergeOrder.length === 0) return null
  const isMerged = (name: string) => view.repos.some((repo) => repo.name === name && repo.stage === 'merged')
  return (
    <Stack gap="xs">
      <Heading level={3}>Merge order</Heading>
      {view.record.mergeOrder.map((name, index) => (
        <Row key={name} justify="between">
          <Text muted={isMerged(name)}>{`${index + 1}. ${name}`}</Text>
          {isMerged(name) ? <Text size="xs" tone="success">merged</Text> : null}
        </Row>
      ))}
    </Stack>
  )
}

function EditRecord({ view }: { view: TicketView }) {
  const { ignoreRepos, mergeOrder } = view.record
  return (
    <Collapsible title="Merge order and ignored repos">
      <Stack gap="sm">
        <Textarea label="Merge order" placeholder="One repo per line, first to merge at the top" rows={5}
          value={read(orderDraft) ?? mergeOrder.join('\n')} onChange={(value) => set(orderDraft, value)} />
        <Button size="sm" variant="outline" disabled={read(orderDraft) === null} onPress={saveOrder}>Save order</Button>
        {view.repos.map((repo) => (
          <Checkbox key={repo.name} label={`Ignore ${repo.name}`} checked={repo.ignored}
            onChange={(checked) => saveRecord({
              ignoreRepos: checked ? [...ignoreRepos, repo.name] : ignoreRepos.filter((name) => name !== repo.name)
            })} />
        ))}
      </Stack>
    </Collapsible>
  )
}

function ForAll({ ticketKey }: { ticketKey: string }) {
  const plan = read(bulkPlan)
  const progress = read(bulkProgress)
  const results = read(bulkResults)
  if (progress) return <Spinner label={progress} />
  if (plan) {
    const { kind, targets, leftOut } = plan
    const words = BULK[kind]
    return (
      <Callout tone="warning" title={words.question(countRepos(targets.length))}>
        <Stack gap="sm">
          <Text size="xs" muted>{words.hint}</Text>
          <Stack gap="none">
            {targets.map(({ repo, detail }) => <Text key={repo} size="xs">{detail ? `${repo}: ${detail}` : repo}</Text>)}
          </Stack>
          {leftOut.length > 0 ? <Text size="xs" muted>{`Left out, as ${words.leftOutReason}: ${leftOut.join(', ')}`}</Text> : null}
          <Row gap="sm">
            <Button size="sm" variant="solid" tone="accent" disabled={read(isActing)} onPress={() => runForAll(ticketKey, kind, targets)}>
              {`${words.button} ${countRepos(targets.length)}`}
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
    <Callout tone={isAll ? 'success' : 'warning'} title={`${done} of ${countRepos(results.items.length)} ${BULK[results.kind].done}`}>
      <Stack gap="xs">
        {results.items.map(({ repo, text, isDone }) => <Text key={repo} size="xs" tone={isDone ? undefined : 'danger'}>{`${repo}: ${text}`}</Text>)}
        <Row><Button size="sm" variant="ghost" onPress={() => set(bulkResults, null)}>Close</Button></Row>
      </Stack>
    </Callout>
  )
}

function Ticket({ view }: { view: TicketView }) {
  const { counts, lastWork, url } = view
  const isBusyFetching = read(isFetching)
  const [latest, pushes] = [planLatest(view), planPush(view)]
  const ask = (plan: typeof latest | typeof pushes) => { set(bulkResults, null); set(bulkPlan, plan) }
  const nextTone: Tone = view.needs.length > 0 || view.stage === null ? 'warning' : stageTone(view.stage)
  return (
    <Stack gap="lg">
      <Stack gap="sm">
        <Row justify="between">
          <Heading level={1}>{view.key}</Heading>
          <Row gap="sm">
            {url === null ? null : <Button size="sm" variant="ghost" onPress={() => shell.openExternal(url)}>Open ticket</Button>}
            <Chip tone={stageTone(view.stage)}>{view.stage ? STAGE_NAMES[view.stage] : 'Stage ?'}</Chip>
          </Row>
        </Row>
        <Grid columns={3} gap="sm">
          <Count label="Code" value={counts.code} view={view} />
          <Count label="CI" value={counts.ci} view={view} />
          <Count label="Merged" value={counts.merged} view={view} />
        </Grid>
      </Stack>
      <Panelled tone={nextTone}>
        <Stack gap="none"><Text size="xs" tone={nextTone} weight="semibold">Next</Text><Text weight="semibold">{view.next}</Text></Stack>
      </Panelled>
      <Problems items={view.problems} />
      <Problems items={read(fetchProblems)} title="Some repos were not fetched" />
      {view.needs.length > 0 ? (
        <Stack gap="sm">
          <SectionTitle text="Needs you" count={view.needs.length} tone={view.needs.some((need) => need.isBroken) ? 'danger' : 'warning'} />
          {view.needs.map((need) => <Need key={`${need.repo} ${need.text}`} need={need} />)}
        </Stack>
      ) : null}
      {view.waiting.length > 0 ? (
        <Stack gap="sm">
          <SectionTitle text="Waiting on others" count={view.waiting.length} tone="neutral" />
          {view.waiting.map((wait) => <Wait key={`${wait.url} ${wait.text}`} wait={wait} />)}
        </Stack>
      ) : null}
      {lastWork ? (
        <Stack gap="xs">
          <Row justify="between"><Heading level={3}>Where was I</Heading><Text size="xs" muted><RelativeTime at={lastWork.at} /></Text></Row>
          <Stack gap="none"><Text weight="medium">{lastWork.repo}</Text><Text size="xs" muted>{lastWork.subject}</Text></Stack>
        </Stack>
      ) : null}
      <MergeOrder view={view} />
      <Stack gap="sm">
        <Row justify="between">
          <Stack gap="none">
            <Heading level={3}>Repos</Heading>
            <Text size="xs" tone={view.rightBranch === counts.total ? 'success' : 'warning'}>{`${view.rightBranch} of ${counts.total} on this ticket`}</Text>
          </Stack>
          <Box direction="row" gap="sm" wrap justify="end">
            <Button size="sm" variant="outline" disabled={read(isActing) || latest.targets.length === 0} onPress={() => ask(latest)}>Get latest for all</Button>
            <Button size="sm" variant="outline" disabled={read(isActing) || pushes.targets.length === 0} onPress={() => ask(pushes)}>Push all</Button>
            <Button size="sm" variant="outline" disabled={isBusyFetching} onPress={() => fetchRepos(view.key)}>
              {isBusyFetching ? 'Fetching…' : 'Fetch'}
            </Button>
          </Box>
        </Row>
        <ForAll ticketKey={view.key} />
        {view.repos.map((repo) => <Repo key={repo.name} repo={repo} now={view.readAt} ticketKey={view.key} />)}
      </Stack>
      <EditRecord view={view} />
      <Text size="xs" muted>Read <RelativeTime at={view.readAt} />. Pull and push counts are from your last fetch.</Text>
    </Stack>
  )
}

export default function Panel() {
  const key = read(selected)
  const view = read(ticket)
  const error = read(failure)
  const problems = read(missing)
  const isBusy = read(isLoading)
  const isEmpty = key === null ? read(list) === null : view === null
  return (
    <Stack gap="md">
      <Row justify="between">
        {key === null ? <Heading level={2}>Tickets</Heading> : <Button size="sm" variant="ghost" onPress={() => open(null)}>All tickets</Button>}
        <IconButton icon="refresh" label="Refresh" variant="ghost" size="sm" disabled={isBusy} onPress={problems.length > 0 ? restart : load} />
      </Row>
      {problems.length > 0 ? <Setup problems={problems} /> : null}
      {error ? <Callout tone="danger" title="Something went wrong">{error}</Callout> : null}
      {isBusy && isEmpty ? <Box padding="md"><Spinner label={key === null ? 'Reading branches' : `Reading ${key}`} /></Box> : null}
      {key === null ? <TicketList /> : view ? <Ticket view={view} /> : null}
    </Stack>
  )
}
