// Small pieces that several parts of the panel draw.
import { Box, Callout, Heading, Row, Stack, Text, type OrcaNode, type Tone } from 'orca'
import type { Fact } from './describe'
import type { Stage } from './protocol'

export const STAGE_NAMES: Record<Stage, string> = { code: 'Code', ci: 'CI', open: 'To merge', merged: 'Merged' }

/** Orca's own badge shows its colour only as a small dot. */
export function Chip({ tone, children }: { tone: Tone; children: OrcaNode }) {
  const isPlain = tone === 'neutral'
  return (
    <Box background={isPlain ? 'muted' : tone} border={isPlain ? true : tone} radius="full" paddingX="sm" shrink={false}>
      <Text size="xs" weight="medium" tone={isPlain ? undefined : tone}>{children}</Text>
    </Box>
  )
}

/** Coloured facts stand out as badges; the rest stays quiet. Keyed by place: two merge requests can say the same, and Orca draws nothing when a key is there twice. */
export function Facts({ facts }: { facts: Fact[] }) {
  return (
    <Box direction="row" gap="xs" wrap align="center">
      {facts.map(({ text, tone }, index) => tone ? <Chip key={index} tone={tone}>{text}</Chip> : <Text key={index} size="xs" muted>{text}</Text>)}
    </Box>
  )
}

export function Lines({ added, removed }: { added: number; removed: number }) {
  return (
    <Row gap="xs">
      {added > 0 ? <Text size="xs" tone="success">{`+${added}`}</Text> : null}
      {removed > 0 ? <Text size="xs" tone="danger">{`−${removed}`}</Text> : null}
    </Row>
  )
}

/** A block set apart by a coloured edge. */
export function Panelled({ tone, children }: { tone?: Tone; children: OrcaNode }) {
  return <Box border={tone ?? true} radius="md" padding="sm" background="card">{children}</Box>
}

export function SectionTitle({ text, count, tone }: { text: string; count: number; tone: Tone }) {
  return <Row gap="sm"><Heading level={3}>{text}</Heading><Chip tone={tone}>{String(count)}</Chip></Row>
}

export function Problems({ items, title = 'Some data is missing' }: { items: string[]; title?: string }) {
  if (items.length === 0) return null
  return (
    <Callout tone="warning" title={title}>
      <Stack gap="xs">{items.map((item, index) => <Text key={index} size="xs">{item}</Text>)}</Stack>
    </Callout>
  )
}


export const countRepos = (count: number) => `${count} ${count === 1 ? 'repo' : 'repos'}`
