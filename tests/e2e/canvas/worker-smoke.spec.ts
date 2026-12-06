import type { Page } from '@playwright/test'

import { expect, test } from '#tests/e2e/fixtures'
import { CanvasHelper } from '#tests/helpers/canvas'
import { waitForSettledScene } from '#tests/helpers/canvas/page-scene'

async function openAndPaintRectangle(page: Page, queryMode: 'on' | 'off'): Promise<Buffer> {
  const canvas = new CanvasHelper(page)
  await page.goto(`/?test&no-chrome&no-rulers&canvasWorker=${queryMode}`)
  await canvas.waitForInit()

  const sceneCanvas = page.getByTestId('scene-canvas-element')
  await expect(sceneCanvas).toHaveAttribute('data-ready', '1')
  await expect(sceneCanvas).toHaveAttribute(
    'data-render-thread',
    queryMode === 'on' ? 'worker' : 'main'
  )
  await expect(page.getByTestId('canvas-element')).toHaveAttribute('data-render-thread', 'main')

  await waitForSettledScene(page)
  const before = await canvas.screenshotCanvasRegion(420, 300)

  await page.evaluate(() => {
    const store = window.openPencil?.getStore?.()
    if (!store) throw new Error('OpenPencil store not initialized')
    const id = store.createShape('RECTANGLE', 120, 100, 260, 180)
    store.updateNode(id, {
      fills: [
        { type: 'SOLID', color: { r: 0.9, g: 0.15, b: 0.2, a: 1 }, opacity: 1, visible: true }
      ]
    })
    store.clearSelection()
    store.requestRender()
  })

  await waitForSettledScene(page)
  canvas.assertNoErrors()
  const after = await canvas.screenshotCanvasRegion(420, 300)
  expect(after.equals(before)).toBe(false)
  return after
}

test('paints visibly on both canvasWorker=on (worker) and canvasWorker=off (main)', async ({
  page
}) => {
  const mainShot = await openAndPaintRectangle(page, 'off')
  const workerShot = await openAndPaintRectangle(page, 'on')

  expect(mainShot.byteLength).toBeGreaterThan(0)
  expect(workerShot.byteLength).toBeGreaterThan(0)
  expect(workerShot.equals(mainShot)).toBe(true)
})

test('toggling profiler HUD forwards to worker surface, syncs metrics, and emits aligned openpencil:* marks', async ({
  page
}) => {
  const canvas = new CanvasHelper(page)
  await page.goto('/?test&no-chrome&no-rulers&canvasWorker=on')
  await canvas.waitForInit()
  await expect(page.getByTestId('scene-canvas-element')).toHaveAttribute(
    'data-render-thread',
    'worker'
  )
  await waitForSettledScene(page)

  const beforeHud = await canvas.screenshotCanvasRegion(340, 220)
  await page.evaluate(() => {
    performance.clearMarks()
    const store = window.openPencil?.getStore?.()
    if (!store) throw new Error('OpenPencil store not initialized')
    store.createShape('RECTANGLE', 80, 80, 140, 100)
    store.clearSelection()
    store.toggleProfiler()
  })

  await expect
    .poll(() =>
      page.evaluate(() => {
        const store = window.openPencil?.getStore?.()
        const remote = store?.canvasRenderers.find((renderer) => !renderer.ck)
        const remoteScene = store?.renderer?.profiler.stats.remoteScene ?? null
        const workerMark = performance.getEntriesByType('mark').find((entry) => {
          if (entry.name !== 'openpencil:render:end' || !(entry instanceof PerformanceMark)) {
            return false
          }
          const detail: unknown = entry.detail
          return (
            typeof detail === 'object' &&
            detail !== null &&
            'renderThread' in detail &&
            detail.renderThread === 'worker'
          )
        })
        return {
          remoteHudVisible: remote?.profiler.hudVisible ?? false,
          hasRemoteScene: remoteScene !== null,
          sceneMs: remoteScene?.sceneMs ?? -1,
          flushMs: remoteScene?.flushMs ?? -1,
          hasWorkerMark: workerMark !== undefined,
          workerMarkWithinClock:
            workerMark !== undefined &&
            workerMark.startTime >= 0 &&
            workerMark.startTime <= performance.now() + 50
        }
      })
    )
    .toMatchObject({
      remoteHudVisible: true,
      hasRemoteScene: true,
      hasWorkerMark: true,
      workerMarkWithinClock: true
    })

  await waitForSettledScene(page)
  await canvas.waitForRender()
  const afterHud = await canvas.screenshotCanvasRegion(340, 220)
  expect(afterHud.equals(beforeHud)).toBe(false)

  await page.evaluate(() => {
    window.openPencil?.getStore?.().toggleProfiler()
  })
  const remoteAfterHide = await page.evaluate(
    () => window.openPencil?.getStore?.().canvasRenderers.find((r) => !r.ck)?.profiler.hudVisible
  )
  expect(remoteAfterHide).toBe(false)
  canvas.assertNoErrors()
})
