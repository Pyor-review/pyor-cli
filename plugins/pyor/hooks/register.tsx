import { atom, read, update } from 'claude-code'
import type { CoreEngineInterface, Register } from 'claude-code'

import type { ReviewStatus } from '../types'

const REFRESH_MS = 15_000
const MODES = [
  { key: 'full', label: 'Full review', args: '' },
  { key: 'plain', label: 'Plain', args: 'plain' },
] as const

const status = atom({ plugin: 'pyor', key: 'status' } as const, null, { shape: 'status-1' })
const isArchiving = atom({ plugin: 'pyor', key: 'isArchiving' } as const, false)

const script = ($: CoreEngineInterface, args: readonly string[], timeoutMs: number) =>
  $.process.run(['node', `${$.plugin.root}/scripts/row.mjs`, ...args], { timeoutMs })

const reason = (stderr: string, exitCode: number) => stderr.trim().split('\n').pop() || `exit ${exitCode}`

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function readStatus($: CoreEngineInterface): Promise<ReviewStatus> {
  try {
    const { exitCode, stdout, stderr } = await script($, [], 10_000)
    return exitCode === 0
      ? (JSON.parse(stdout) as ReviewStatus)
      : { isRepo: false, error: reason(stderr, exitCode) }
  } catch (error) {
    return { isRepo: false, error: message(error) }
  }
}

async function refresh($: CoreEngineInterface) {
  const next = await readStatus($)
  await update($, status, () => next)
}

export const register: Register = (on, options) => {
  if (options.show_review_row === false) return

  on('session.start', async ($, e, next) => {
    // a reload mid-archive leaves the flag behind
    await update($, isArchiving, () => false)
    void refresh($)
    $.clock.every(REFRESH_MS, () => void refresh($))

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, status)
    const archiving = await read($, isArchiving)
    if (e.props.hasSurvey || !current) return next(e)

    const { Box, Text, Button } = $.ui.resolve(e)
    if (!current.isRepo) {
      return current.error ? <Text dimColor>Pyor: status unavailable ({current.error})</Text> : next(e)
    }

    const act = async (args: readonly string[], failure: string) => {
      try {
        const { exitCode, stderr } = await script($, args, 20_000)
        if (exitCode !== 0) $.ui.toast(`${failure}: ${reason(stderr, exitCode)}`)
      } catch (error) {
        $.ui.toast(`${failure}: ${message(error)}`)
      }
    }
    const openReview = () => act(['open'], 'Pyor did not open')
    const archiveReview = async () => {
      if (await read($, isArchiving)) return
      await update($, isArchiving, () => true)
      await act(['archive', '--session', current.session], 'Pyor did not archive it')
      await refresh($)
      await update($, isArchiving, () => false)
    }
    const startReview = (args: string) => async () => {
      await $.command.run({ command: 'pyor:review', args })
    }

    const tone = !current.exists
      ? ({ color: 'inactive', label: 'Not started' } as const)
      : current.archivedAt
        ? ({ color: 'inactive', label: 'Archived' } as const)
        : current.listening
          ? ({ color: 'success', label: 'Listening' } as const)
          : ({ color: 'warning', label: 'Not listening' } as const)
    const isNarrow = e.surface === 'terminal' && e.props.bodyColumns < 72
    const title = current.exists ? (current.title ?? current.head) : 'No Pyor review'
    const canAct = current.exists && !current.archivedAt

    // hidden while Claude works, so a review cannot be started twice
    const modeButtons = !e.props.isWorking && (
      <Box flexDirection="row" alignItems="center" gap="xs">
        {MODES.map(mode => (
          <Button key={mode.key} variant="secondary" onPress={startReview(mode.args)}>
            {mode.label}
          </Button>
        ))}
      </Box>
    )
    const header = (
      <Box flexDirection="row" alignItems="center" gap="sm" minWidth={0} flexShrink={1}>
        <Text color={tone.color}>●</Text>
        <Text weight="medium" wrap="truncate-end">
          {title}
        </Text>
        <Text size="footnote" color={tone.color}>
          {tone.label}
        </Text>
        {current.appRunning === false && (
          <Text size="footnote" color="subtle">
            · app closed
          </Text>
        )}
      </Box>
    )

    if (!canAct) {
      return (
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap="md" rowGap="sm">
          {header}
          <Box flexGrow={1} />
          {modeButtons}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap="sm">
        {header}
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" columnGap="md" rowGap="sm">
          {modeButtons}
          <Box flexGrow={1} />
          <Box flexDirection="row" alignItems="center" gap="xs">
            {archiving && <Text dimColor>Archiving…</Text>}
            {!archiving && current.reviewId && (
              <Button key="archive" variant="secondary" onPress={archiveReview}>
                Archive
              </Button>
            )}
            <Button key="open" variant="primary" onPress={openReview}>
              {isNarrow ? 'Open' : 'Open in Pyor'}
            </Button>
          </Box>
        </Box>
      </Box>
    )
  })
}
