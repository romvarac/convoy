import {
  Box, Button, Callout, Checkbox, Collapsible, EmptyState, Grid, Heading, IconButton, List, ListItem, Progress,
  read, RelativeTime, Row, set, shell, Spinner, Stack, Text, Textarea, type OrcaNode, type Tone
} from 'orca'
import type { SettingProblem } from './config'
import { GROUPS, groupOf, isCiRunning, nameParts, stageTone } from './describe'
import { ActionList, ForAll } from './for-all'
import { Chip, countRepos, Panelled, Problems, SectionTitle, STAGE_NAMES } from './parts'
import { type AssignedTicket, LISTED_WEEKS, type NeedView, type RepoView, type TicketListItem, type TicketStatus, type TicketView, type WaitView } from './protocol'
import { hasLocalBranch, Repo } from './repo'
import {
  failure, fetchProblems, finishTags, hideNeed, isActing, isFetching, isLoading, isRepoListOpen, list, load, loadTags, missing,
  missedFailures, needShown, open, openRepo, orderDraft, restart, saveOrder, saveRecord, selected, showNeed, showsActions, showsDone, tags, ticket
} from './state'

export { setup } from './state'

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

type Item = { key: string; name: string; status: TicketStatus | null }

/** One ticket. Its status is left out where it only repeats the title of the group. */
function TicketItem({ item, where, at, isStalled = false, onPress }: { item: Item; where: string; at: number | null; isStalled?: boolean; onPress: () => unknown }) {
  const { area, name } = nameParts(item.name)
  const { title, tone } = GROUPS[groupOf(item.status)]
  const { status } = item
  const chip = status && status.name.toLowerCase() !== title.toLowerCase() ? <Chip tone={tone}>{status.name}</Chip> : isStalled ? <Chip tone="warning">stalled</Chip> : null
  return (
    <ListItem onPress={onPress}>
      <Stack gap="xs">
        <Row justify="between">
          <Text size="xs" muted weight="medium">{item.key}</Text>
          {at === null ? null : <Text size="xs" muted><RelativeTime at={at} format="short" /></Text>}
        </Row>
        {name ? <Text weight="semibold">{name}</Text> : null}
        <Row justify="between">
          <Text size="xs" muted>{area ? `${area} · ${where}` : where}</Text>
          {chip}
        </Row>
      </Stack>
    </ListItem>
  )
}

function TicketItems({ label, tone, tickets, assigned = [] }: { label: string; tone?: Tone; tickets: TicketListItem[]; assigned?: AssignedTicket[] }) {
  return (
    <Panelled tone={tone}>
      <List label={label}>
        {tickets.map((item) => (
          <TicketItem key={item.key} item={item} where={countRepos(item.repoCount)} at={item.lastCommitAt}
            isStalled={item.status === null && item.stalled} onPress={() => open(item.key)} />
        ))}
        {assigned.map((item) => (
          <TicketItem key={item.key} item={item} where="No branch yet, opens in Jira" at={null} onPress={() => shell.openExternal(item.url)} />
        ))}
      </List>
    </Panelled>
  )
}

function DoneTickets({ tickets }: { tickets: TicketListItem[] }) {
  const isOpen = read(showsDone)
  return (
    <Stack gap="sm">
      <Row><Button size="sm" variant="ghost" icon={isOpen ? 'collapse' : 'expand'} onPress={() => set(showsDone, !isOpen)}>{`Done (${tickets.length})`}</Button></Row>
      {isOpen ? <TicketItems label="Done" tickets={tickets} /> : null}
    </Stack>
  )
}

const OPEN_GROUPS = ['todo', 'progress', 'review', 'none'] as const

function TicketList() {
  const value = read(list)
  if (!value) return null
  const { tickets, assigned, done, olderCount } = value
  const older = olderCount === 0 ? null
    : `${olderCount} older ${olderCount === 1 ? 'ticket' : 'tickets'}, with no commit in ${LISTED_WEEKS} weeks, ${olderCount === 1 ? 'is' : 'are'} not shown.`
  const isEmpty = tickets.length + assigned.length === 0
  const isSorted = assigned.length > 0 || tickets.some(({ status }) => status !== null)
  const groups = OPEN_GROUPS.map((group) => ({
    ...GROUPS[group], tickets: tickets.filter(({ status }) => groupOf(status) === group), assigned: assigned.filter(({ status }) => groupOf(status) === group)
  })).filter((group) => group.tickets.length + group.assigned.length > 0)
  return (
    <Stack gap="lg">
      <Problems items={value.problems} />
      {!isEmpty ? null : done.length > 0 || older
        ? <EmptyState title={done.length > 0 ? 'No open tickets' : 'No recent tickets'} description={older ?? undefined} />
        : <EmptyState title="No ticket branches" description="No local branch name has one of your ticket prefixes." />}
      {isSorted ? groups.map((group) => (
        <Stack key={group.title} gap="sm">
          <SectionTitle text={group.title} count={group.tickets.length + group.assigned.length} tone={group.tone} />
          <TicketItems label={group.title} tone={group.tone === 'neutral' ? undefined : group.tone} tickets={group.tickets} assigned={group.assigned} />
        </Stack>
      )) : isEmpty ? null : <TicketItems label="Tickets" tickets={tickets} />}
      {done.length > 0 ? <DoneTickets tickets={done} /> : null}
      {older && !isEmpty ? <Text size="xs" muted>{older}</Text> : null}
    </Stack>
  )
}

function Tags() {
  const { tags: items, problems } = read(tags)
  if (items.length === 0 && problems.length === 0) return null
  return (
    <Stack gap="sm">
      <Problems items={problems} title="Some tags in Jira were not read" />
      {items.length > 0 ? <SectionTitle text="Tagged you" count={items.length} tone="warning" /> : null}
      {items.map(({ key, title, author, at, text, url, ids }) => (
        <Panelled key={key} tone="warning">
          <Stack gap="xs">
            <Text weight="medium">{`${key} · ${title}`}</Text>
            <Text size="xs" muted>{author}{ids.length > 1 ? ` and ${ids.length - 1} more` : ''}, <RelativeTime at={at} /></Text>
            <Text size="xs">{text}</Text>
            <Row gap="sm">
              <Button size="sm" variant="outline" onPress={() => shell.openExternal(url)}>Open comment</Button>
              <Button size="sm" variant="ghost" onPress={() => finishTags(ids)}>Done</Button>
            </Row>
          </Stack>
        </Panelled>
      ))}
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

function Need({ need, index, repo, isShown, children }: { need: NeedView; index: number; repo: RepoView | undefined; isShown: boolean; children?: OrcaNode }) {
  const { url, linkText } = need
  return (
    <Stack gap="sm">
      <Row justify="between">
        <Stack gap="xs">
          <Text weight="medium">{need.repo}</Text>
          <Row><Chip tone={need.isBroken ? 'danger' : 'warning'}>{need.text}</Chip></Row>
        </Stack>
        <Row gap="sm">
          {url === null ? null : <Button variant="outline" size="sm" onPress={() => shell.openExternal(url)}>{linkText}</Button>}
          {repo ? (
            <Button variant="outline" size="sm" onPress={() => (isShown ? hideNeed() : showNeed(need, index, hasLocalBranch(repo)))}>{isShown ? 'Hide repo' : 'Show repo'}</Button>
          ) : null}
        </Row>
      </Row>
      {children}
    </Stack>
  )
}

/** The repo that was opened from "Needs you". */
const shownAbove = (view: TicketView) => view.repos.find(({ name }) => name === read(needShown)?.repo)

function Needs({ view }: { view: TicketView }) {
  const { needs } = view
  const shown = read(needShown)
  const above = shownAbove(view)
  if (needs.length === 0 && !above) return null
  const card = above ? <Repo key="shown" repo={above} now={view.readAt} ticketKey={view.key} /> : null
  // Once done, the item is gone or has other words. Its repo stays here, as it shows how the action went.
  const same = shown && (needs.find(({ repo, text, url }) => repo === shown.repo && text === shown.text && url === shown.url) ?? needs.find(({ repo }) => repo === shown.repo))
  const items = needs.map((need, index) => (
    <Need key={index} need={need} index={index} repo={view.repos.find(({ name }) => name === need.repo)} isShown={need === same}>{need === same ? card : null}</Need>
  ))
  return (
    <Stack gap="sm">
      {needs.length > 0 ? <SectionTitle text="Needs you" count={needs.length} tone={needs.some((need) => need.isBroken) ? 'danger' : 'warning'} /> : null}
      {shown && card && !same ? [...items.slice(0, shown.index), card, ...items.slice(shown.index)] : items}
    </Stack>
  )
}

/** Folded, it still has the open repo, as that shows how an action went. */
function RepoList({ view }: { view: TicketView }) {
  const above = shownAbove(view)
  const repos = read(isRepoListOpen) ? view.repos : view.repos.filter((repo) => repo.name === read(openRepo) && repo !== above)
  return (
    <>
      {repos.map((repo, index) => repo === above
        ? <Text key={index} size="xs" muted>{`${repo.name} is shown above`}</Text>
        : <Repo key={index} repo={repo} now={view.readAt} ticketKey={view.key} />)}
    </>
  )
}

function MissedFailures() {
  const items = read(missedFailures)
  if (items.length === 0) return null
  return (
    <Callout tone="danger" title="This did not work">
      <Stack gap="xs">
        {items.map((text, index) => <Text key={index} size="xs">{text}</Text>)}
        <Row><Button size="sm" variant="ghost" onPress={() => set(missedFailures, [])}>Close</Button></Row>
      </Stack>
    </Callout>
  )
}

function MergeOrder({ view }: { view: TicketView }) {
  if (view.record.mergeOrder.length === 0) return null
  const isMerged = (name: string) => view.repos.some((repo) => repo.name === name && repo.stage === 'merged')
  return (
    <Stack gap="xs">
      <Heading level={3}>Merge order</Heading>
      {view.record.mergeOrder.map((name, index) => (
        <Row key={index} justify="between">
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
        {view.repos.map((repo, index) => (
          <Checkbox key={index} label={`Ignore ${repo.name}`} checked={repo.ignored}
            onChange={(checked) => saveRecord({
              ignoreRepos: checked ? [...ignoreRepos, repo.name] : ignoreRepos.filter((name) => name !== repo.name)
            })} />
        ))}
      </Stack>
    </Collapsible>
  )
}

function Ticket({ view }: { view: TicketView }) {
  const { counts, lastWork, url } = view
  const nextTone: Tone = view.needs.length > 0 || view.stage === null || view.repos.some(({ merge }) => merge) ? 'warning' : stageTone(view.stage)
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
      <Needs view={view} />
      {view.waiting.length > 0 ? (
        <Stack gap="sm">
          <SectionTitle text="Waiting on others" count={view.waiting.length} tone="neutral" />
          {view.waiting.map((wait, index) => <Wait key={index} wait={wait} />)}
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
            <Row><Button size="sm" variant="ghost" icon={read(isRepoListOpen) ? 'collapse' : 'expand'} onPress={() => set(isRepoListOpen, !read(isRepoListOpen))}>Repos</Button></Row>
            <Text size="xs" tone={view.rightBranch === counts.total ? 'success' : 'warning'}>{`${view.rightBranch} of ${counts.total} on this ticket`}</Text>
          </Stack>
          <Row gap="sm">
            {read(isFetching) ? <Spinner label="Fetching" /> : null}
            <IconButton icon="more" label="Actions for all repos" variant="outline" size="sm" disabled={read(isActing)}
              onPress={() => set(showsActions, !read(showsActions))} />
          </Row>
        </Row>
        {read(showsActions) && !read(isActing) ? <ActionList view={view} /> : null}
        <ForAll ticketKey={view.key} />
        <RepoList view={view} />
      </Stack>
      <EditRecord view={view} />
      <Text size="xs" muted>Read <RelativeTime at={view.readAt} />. Pull and push counts are from your last fetch.{isCiRunning(view.repos) ? ' Refreshes by itself while CI runs.' : ''}</Text>
    </Stack>
  )
}

const refreshAll = () => Promise.all([load(), loadTags(true)])

export default function Panel() {
  const key = read(selected)
  const view = read(ticket)
  const error = read(failure)
  const problems = read(missing)
  const isBusy = read(isLoading)
  const tagCount = read(tags).tags.length
  const isEmpty = key === null ? read(list) === null : view === null
  return (
    <Stack gap="md">
      <Row justify="between">
        {key === null ? <Heading level={2}>Tickets</Heading> : <Button size="sm" variant="ghost" onPress={() => open(null)}>{tagCount > 0 ? `All tickets · tagged you in ${tagCount}` : 'All tickets'}</Button>}
        <IconButton icon="refresh" label="Refresh" variant="ghost" size="sm" disabled={isBusy} onPress={() => (problems.length > 0 ? restart() : refreshAll())} />
      </Row>
      {problems.length > 0 ? <Setup problems={problems} /> : null}
      {error ? <Callout tone="danger" title="Something went wrong">{error}</Callout> : null}
      <MissedFailures />
      {isBusy && isEmpty ? <Box padding="md"><Spinner label={key === null ? 'Reading branches' : `Reading ${key}`} /></Box> : null}
      {key === null && problems.length === 0 ? <Tags /> : null}
      {key === null ? <TicketList /> : view ? <Ticket view={view} /> : null}
    </Stack>
  )
}
