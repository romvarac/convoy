import {
  Box, Button, Callout, Checkbox, Collapsible, EmptyState, Grid, Heading, IconButton, List, ListItem, Progress,
  read, RelativeTime, Row, set, shell, Spinner, Stack, Text, Textarea, type Tone
} from 'orca'
import type { SettingProblem } from './config'
import { isCiRunning, stageTone } from './describe'
import { ForAll, planLatest, planPush, planSwitch } from './for-all'
import { Chip, Panelled, Problems, SectionTitle, STAGE_NAMES } from './parts'
import { LISTED_WEEKS, type NeedView, type TicketView, type WaitView } from './protocol'
import { Repo } from './repo'
import {
  bulkPlan, bulkResults, failure, fetchProblems, fetchRepos, isActing, isFetching, isLoading, list, load, missing, open,
  orderDraft, restart, saveOrder, saveRecord, selected, ticket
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

function Ticket({ view }: { view: TicketView }) {
  const { counts, lastWork, url } = view
  const isBusyFetching = read(isFetching)
  const [switches, latest, pushes] = [planSwitch(view), planLatest(view), planPush(view)]
  const ask = (plan: typeof switches | typeof latest | typeof pushes) => { set(bulkResults, null); set(bulkPlan, plan) }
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
            <Button size="sm" variant="outline" disabled={read(isActing) || switches.targets.length === 0} onPress={() => ask(switches)}>Switch all</Button>
            <Button size="sm" variant="outline" disabled={read(isActing) || latest.targets.length === 0} onPress={() => ask(latest)}>Get latest for all</Button>
            <Button size="sm" variant="outline" disabled={read(isActing) || pushes.targets.length === 0} onPress={() => ask(pushes)}>Push all</Button>
            <Button size="sm" variant="outline" disabled={isBusyFetching || read(isActing)} onPress={() => fetchRepos(view.key)}>
              {isBusyFetching ? 'Fetching…' : 'Fetch'}
            </Button>
          </Box>
        </Row>
        <ForAll ticketKey={view.key} />
        {view.repos.map((repo) => <Repo key={repo.name} repo={repo} now={view.readAt} ticketKey={view.key} />)}
      </Stack>
      <EditRecord view={view} />
      <Text size="xs" muted>Read <RelativeTime at={view.readAt} />. Pull and push counts are from your last fetch.{isCiRunning(view.repos) ? ' Refreshes by itself while CI runs.' : ''}</Text>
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
        <IconButton icon="refresh" label="Refresh" variant="ghost" size="sm" disabled={isBusy} onPress={() => (problems.length > 0 ? restart() : load())} />
      </Row>
      {problems.length > 0 ? <Setup problems={problems} /> : null}
      {error ? <Callout tone="danger" title="Something went wrong">{error}</Callout> : null}
      {isBusy && isEmpty ? <Box padding="md"><Spinner label={key === null ? 'Reading branches' : `Reading ${key}`} /></Box> : null}
      {key === null ? <TicketList /> : view ? <Ticket view={view} /> : null}
    </Stack>
  )
}
