// The card of one repo, and what it shows when it is open.
import { Box, Button, Callout, CodeView, List, ListItem, plugin, read, RelativeTime, Row, set, shell, Spinner, Stack, Text } from 'orca'
import { branchFacts, describeCheckout, devFact, isElsewhere, pipelineFact, shortBranch, stageTone, worstTone, type Fact } from './describe'
import { pushesOf } from './for-all'
import { MergeCard } from './merge'
import { Chip, Facts, Lines, Panelled, STAGE_NAMES } from './parts'
import type { BranchChanges, BranchView, DevMerge, RepoView } from './protocol'
import {
  act, actIn, cancelMerge, changes, conflictFound, devToConfirm, diff, finishMerge, getLatest, isActing, isFetching, load,
  mergeToDev, openFile, openRepo, pull, push, repoFailure, repoNotice, resolveConflict, showFile, showsAllDev, switchTo,
  toggleRepo
} from './state'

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

function SwitchButtons({ repo, ticketKey }: { repo: RepoView; ticketKey: string }) {
  if (repo.stage === 'merged') return null
  const names = repo.branches.flatMap(({ name }) => name ?? [])
  return names.filter((name) => name !== repo.currentBranch).map((name) => (
    <Button key={name} size="sm" variant="solid" tone="accent" disabled={read(isActing)} onPress={() => switchTo(ticketKey, repo.name, name)}>
      {names.length > 1 ? `Switch to ${shortBranch(name)}` : 'Switch to ticket branch'}
    </Button>
  ))
}

function RepoActions({ repo, ticketKey }: { repo: RepoView; ticketKey: string }) {
  const isBusy = read(isActing)
  const current = repo.branches.find(({ name }) => name !== null && name === repo.currentBranch)
  const sync = current?.sync
  const targets = repo.devMerge?.targets ?? []
  const devMrUrl = repo.devMerge?.pipeline?.mrUrl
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
      {current?.name && !current.isDev && repo.stage !== 'merged' ? (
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
      {devMrUrl ? <Button size="sm" variant="ghost" onPress={() => shell.openExternal(devMrUrl)}>Open MR dev</Button> : null}
      {repo.checkout === 'not-cloned' ? null : (
        <Button size="sm" variant="outline" icon="terminal" disabled={isBusy}
          onPress={() => act(() => plugin.request('repo.openTerminal', { repo: repo.name }), false)}>Terminal</Button>
      )}
      {repo.checkout === 'not-cloned' ? null : (
        <Button size="sm" variant="outline" disabled={isBusy}
          onPress={() => act(() => plugin.request('repo.openEditor', { repo: repo.name }), false)}>Open editor</Button>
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
        {read(isActing) && !read(isFetching) ? <Spinner label="Working" /> : null}
        {notice ? <Text size="xs" tone={notice.isDone ? 'success' : 'warning'}>{notice.text}</Text> : null}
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

const devFacts = (merge: DevMerge): Fact[] => [devFact(merge), ...(merge.pipeline ? [pipelineFact(merge.pipeline.status)] : [])]

export const hasLocalBranch = (repo: RepoView) => repo.branches.some((branch) => branch.name !== null)

export function Repo({ repo, now, ticketKey }: { repo: RepoView; now: number; ticketKey: string }) {
  const { merge } = repo
  const checkout = describeCheckout(repo)
  const isWrong = isElsewhere(repo)
  const isOpen = read(openRepo) === repo.name
  const hasBranch = hasLocalBranch(repo)
  const factsOf = (branch: BranchView) =>
    [...branchFacts(branch, now, repo.stage === null), ...(repo.devMerge?.branch === branch.name ? devFacts(repo.devMerge) : [])]
  const urgent = worstTone(repo.branches.filter(({ isDev }) => !isDev).flatMap(factsOf)) ?? (isWrong || merge ? 'warning' : repo.stage === 'merged' ? 'success' : undefined)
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
