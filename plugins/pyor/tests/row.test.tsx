import { expect, test } from 'claude-code/testing'

const STATUS = {
  isRepo: true, head: 'feature-x', base: 'main', session: 's-1',
  exists: true, reviewId: 'r-1', title: 'Sessions under order tickets', archivedAt: null,
  listening: true, appRunning: true,
}

const row = (bodyColumns: number, isWorking: boolean) => ({
  plugin: 'pyor',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking, maxRows: 10, bodyColumns,
    scroll: { offset: 0, bodyRows: 10 }, view: {} },
}) as const

test('the row draws at wide and narrow widths, without mode buttons mid-turn', async ($, on) => {
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify(STATUS), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    for (const width of [140, 60]) {
      for (const isWorking of [false, true]) {
        const ui = await $.ui.mount({ ...row(width, isWorking), surface })
        expect(await ui.find({ type: 'Button', key: 'open' })).toBeTruthy()
        expect(await ui.find({ type: 'Button', key: 'archive' })).toBeTruthy()
        expect(Boolean(await ui.find({ type: 'Button', key: 'full' }))).toBe(!isWorking)
        await ui.unmount()
      }
    }
  }
})

test('the row stays away until the branch has a review', async ($, on) => {
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify({ ...STATUS, exists: false, reviewId: null, title: null }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('clock.every', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...row(140, false), surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  expect(await ui.find({ type: 'Button', key: 'full' })).toBeFalsy()
  await ui.unmount()
})

test('the row stays away when turned off', { options: { show_review_row: false } }, async ($, on) => {
  let runs = 0
  on('process.run', () => {
    runs += 1
    return { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...row(140, false), surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  expect(runs).toBe(0)
  await ui.unmount()
})
