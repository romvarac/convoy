// The repos of a ticket, in a section per stage.
import { Button, read, Row, set, Stack, Text } from 'orca'
import { isReleaseOpen } from './describe'
import { STAGE_NAMES } from './parts'
import type { RepoView, Stage, TicketView } from './protocol'
import { Repo } from './repo'
import { isRepoListOpen, needShown, openRepo, sectionsOpen } from './state'

export type Section = Stage | 'unknown' | 'ignored'
/** In the order of `TicketView.repos`. */
const SECTIONS: [Section, string][] = [
  ['unknown', 'Stage ?'], ['code', STAGE_NAMES.code], ['ci', STAGE_NAMES.ci], ['open', STAGE_NAMES.open], ['merged', STAGE_NAMES.merged], ['ignored', 'Ignored']
]
/** Nothing is left to do in these, unless a pipeline after a merge still runs or failed. */
const isFoldedAtFirst = (section: Section, repos: RepoView[]) => section === 'ignored' || (section === 'merged' && !repos.some(isReleaseOpen))

const sectionOf = ({ ignored, stage }: RepoView): Section => ignored ? 'ignored' : stage ?? 'unknown'

/** The repo that was opened from "Needs you". */
export const shownAbove = (view: TicketView) => view.repos.find(({ name }) => name === read(needShown)?.repo)

/** What is folded still has the open repo, as that shows how an action went. */
export function RepoList({ view }: { view: TicketView }) {
  const above = shownAbove(view)
  const isInSight = (repo: RepoView) => repo.name === read(openRepo) && repo !== above
  const draw = (repo: RepoView, index: number) => repo === above
    ? <Text key={index} size="xs" muted>{`${repo.name} is shown above`}</Text>
    : <Repo key={index} repo={repo} now={view.readAt} ticketKey={view.key} />
  if (!read(isRepoListOpen)) return <>{view.repos.filter(isInSight).map(draw)}</>
  const sections = SECTIONS.map(([section, title]) => ({ section, title, repos: view.repos.filter((repo) => sectionOf(repo) === section) }))
    .filter(({ repos }) => repos.length > 0)
  return (
    <>
      {sections.map(({ section, title, repos }) => {
        const isOpen = read(sectionsOpen)[section] ?? (sections.length === 1 || !isFoldedAtFirst(section, repos))
        return (
          <Stack key={section} gap="sm">
            <Row>
              <Button size="sm" variant="ghost" icon={isOpen ? 'collapse' : 'expand'} onPress={() => set(sectionsOpen, { ...read(sectionsOpen), [section]: !isOpen })}>
                {`${title} (${repos.length})`}
              </Button>
            </Row>
            {(isOpen ? repos : repos.filter(isInSight)).map(draw)}
          </Stack>
        )
      })}
    </>
  )
}
