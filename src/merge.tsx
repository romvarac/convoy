// The card of a merge that the person is resolving in their editor.
import { atom, Box, Button, Callout, read, set, Stack, Text } from 'orca'
import { shortBranch } from './describe'
import type { MergeView } from './protocol'

const FILES_SHOWN = 10
/** What a second press does. */
const step = atom<'push' | 'cancel' | null>(null)

export function resetMergeStep(): void {
  set(step, null)
}

type Actions = { onOpen(): void; onRefresh(): void; onFinish(): void; onCancel(): void }

export function MergeCard({ merge, isBusy, onOpen, onRefresh, onFinish, onCancel }: { merge: MergeView; isBusy: boolean } & Actions) {
  const { branch, into, from, left, isCommitted } = merge
  const isToDev = into !== branch
  const asked = read(step)
  const confirm = (action: () => void) => () => { resetMergeStep(); action() }
  const more = left.length - FILES_SHOWN
  // The bright button is the next thing to do.
  const bright = { variant: 'solid', tone: 'accent' } as const
  const plain = { variant: 'outline' } as const
  return (
    <Callout tone={left.length > 0 ? 'warning' : 'success'} title={`Merging ${shortBranch(from)} into ${shortBranch(into)}`}>
      <Stack gap="sm">
        <Text size="xs">{left.length > 0 ? `Files with conflicts left: ${left.length}` : isCommitted ? 'Committed, not pushed yet.' : 'No conflicts left.'}</Text>
        {left.length > 0 ? (
          <Stack gap="none">
            {left.slice(0, FILES_SHOWN).map((file) => <Text key={file} size="xs">{file}</Text>)}
            {more > 0 ? <Text size="xs" muted>{`and ${more} more`}</Text> : null}
          </Stack>
        ) : null}
        {left.length > 0 ? <Text size="xs" muted>A file is done once its conflict marks are gone. If you keep it exactly as it was, or delete it, stage it.</Text> : null}
        {asked ? (
          <>
            <Text size="xs">{asked === 'push'
              ? `Commits the merge, pushes ${into} and goes back to ${shortBranch(branch)}.`
              : 'What you resolved so far is lost.'}</Text>
            <Box direction="row" gap="sm" wrap>
              {asked === 'push'
                ? <Button size="sm" variant="solid" tone="accent" disabled={isBusy} onPress={confirm(onFinish)}>{`Push to ${shortBranch(into)}`}</Button>
                : <Button size="sm" variant="solid" tone="danger" disabled={isBusy} onPress={confirm(onCancel)}>Drop the merge</Button>}
              <Button size="sm" variant="ghost" onPress={resetMergeStep}>Back</Button>
            </Box>
          </>
        ) : (
          <Box direction="row" gap="sm" wrap>
            <Button size="sm" {...(left.length > 0 ? bright : plain)} disabled={isBusy} onPress={onOpen}>Open editor</Button>
            <Button size="sm" variant="outline" disabled={isBusy} onPress={onRefresh}>Check again</Button>
            <Button size="sm" {...(left.length > 0 ? plain : bright)} disabled={isBusy} onPress={isToDev ? () => set(step, 'push') : onFinish}>
              {isToDev ? 'Finish and push' : 'Finish merge'}
            </Button>
            {isCommitted ? null : <Button size="sm" variant="ghost" disabled={isBusy} onPress={() => set(step, 'cancel')}>Cancel merge</Button>}
          </Box>
        )}
      </Stack>
    </Callout>
  )
}
