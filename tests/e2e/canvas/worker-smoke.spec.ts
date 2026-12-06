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
