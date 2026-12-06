import type { Page } from '@playwright/test'

import { expect, test } from '#tests/e2e/fixtures'
import { CanvasHelper } from '#tests/helpers/canvas'
import { waitForSettledScene } from '#tests/helpers/canvas/page-scene'

async function paintSharpRect(page: Page) {
  await page.evaluate(() => {
    const store = window.openPencil?.getStore?.()
    if (!store) throw new Error('OpenPencil store not initialized')
    const id = store.createShape('RECTANGLE', 80, 60, 220, 140)
    store.updateNode(id, {
      fills: [
        { type: 'SOLID', color: { r: 0.14, g: 0.56, b: 0.92, a: 1 }, opacity: 1, visible: true }
      ]
    })
    store.clearSelection()
    store.requestRender()
  })
}

async function renderAfterResize(page: Page, mode: 'on' | 'off'): Promise<Buffer> {
  const canvas = new CanvasHelper(page)
  await page.setViewportSize({ width: 900, height: 600 })
  await page.goto(`/?test&no-chrome&no-rulers&canvasWorker=${mode}`)
  await canvas.waitForInit()

  const sceneCanvas = page.getByTestId('scene-canvas-element')
  await expect(sceneCanvas).toHaveAttribute('data-ready', '1')
  await expect(sceneCanvas).toHaveAttribute('data-render-thread', mode === 'on' ? 'worker' : 'main')

  await paintSharpRect(page)
  await waitForSettledScene(page)

  // Resize across odd and even CSS dimensions post-transfer; must never throw InvalidStateError or skew.
  for (const size of [
    { width: 643, height: 421 },
    { width: 1024, height: 700 }
  ]) {
    await page.setViewportSize(size)
    await page.waitForFunction(
      ({ width }) => {
        const area = document.querySelector<HTMLElement>('[data-test-id="canvas-area"]')
        const el = document.querySelector<HTMLCanvasElement>(
          '[data-test-id="scene-canvas-element"]'
        )
        if (!area || !el) return false
        const box = area.getBoundingClientRect()
        const pinnedW = Number.parseFloat(el.style.width)
        const pinnedH = Number.parseFloat(el.style.height)
        return (
          window.innerWidth === width &&
          Number.isInteger(pinnedW) &&
          Number.isInteger(pinnedH) &&
          pinnedW === Math.round(box.right) - Math.round(box.left) &&
          pinnedH === Math.round(box.bottom) - Math.round(box.top)
        )
      },
      size,
      { timeout: 10_000 }
    )
  }

  await waitForSettledScene(page)
  canvas.assertNoErrors()
  return canvas.screenshotCanvasRegion(420, 300)
}

test('resizes transferred worker canvas to whole CSS pixels without InvalidStateError or skew', async ({
  page
}) => {
  const mainShot = await renderAfterResize(page, 'off')
  const workerShot = await renderAfterResize(page, 'on')
  expect(workerShot.byteLength).toBeGreaterThan(0)
  expect(workerShot.equals(mainShot)).toBe(true)
})

test('coalesces pan/zoom per frame, forwards DPR changes, and reports resolved color presentation', async ({
  page,
  context
}) => {
  await page.addInitScript(() => {
    const sent: Array<{ type: string; dpr?: number; panX?: number; zoom?: number }> = []
    Reflect.set(window, '__workerCommands', sent)
    const originalPost = Worker.prototype.postMessage
    Worker.prototype.postMessage = function patchedPostMessage(
      message: unknown,
      transferOrOptions?: StructuredSerializeOptions | Transferable[]
    ) {
      if (typeof message === 'object' && message !== null && 'type' in message) {
        const record = message as {
          type: string
          dpr?: number
          state?: { panX: number; zoom: number; dpr: number }
        }
        sent.push({
          type: record.type,
          dpr: record.dpr ?? record.state?.dpr,
          panX: record.state?.panX,
          zoom: record.state?.zoom
        })
      }
      if (transferOrOptions === undefined) return originalPost.call(this, message)
      if (Array.isArray(transferOrOptions)) {
        return originalPost.call(this, message, { transfer: transferOrOptions })
      }
      return originalPost.call(this, message, transferOrOptions)
    }
  })

  const canvas = new CanvasHelper(page)
  await page.goto('/?test&no-chrome&no-rulers&canvasWorker=on')
  await canvas.waitForInit()
  await expect(page.getByTestId('scene-canvas-element')).toHaveAttribute(
    'data-render-thread',
    'worker'
  )

  await paintSharpRect(page)
  await waitForSettledScene(page)

  // Burst 10 rapid pan/zoom updates in one synchronous turn; only 1 render should post on the next rAF.
  const coalesced = await page.evaluate(
    () =>
      new Promise<{ renderPosts: number; lastPanX: number | undefined; livePanX: number }>(
        (resolve) => {
          const store = window.openPencil?.getStore?.()
          if (!store) throw new Error('OpenPencil store not initialized')
          const sent = Reflect.get(window, '__workerCommands') as Array<{
            type: string
            panX?: number
          }>
          const startIndex = sent.length
          store.setNavigationPhase('pan', performance.now())
          for (let step = 0; step < 5; step++) store.pan(24, -10)
          // Reverse direction inside the same frame before flush.
          store.setNavigationPhase('settling', performance.now())
          store.setNavigationPhase('pan', performance.now())
          for (let step = 0; step < 5; step++) store.pan(-12, 6)
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const posted = sent.slice(startIndex).filter((cmd) => cmd.type === 'render')
              resolve({
                renderPosts: posted.length,
                lastPanX: posted.at(-1)?.panX,
                livePanX: store.state.panX
              })
            })
          })
        }
      )
  )
  expect(coalesced.renderPosts).toBe(1)
  expect(coalesced.lastPanX).toBe(coalesced.livePanX)

  await page.evaluate(() => {
    const store = window.openPencil?.getStore?.()
    store?.setNavigationPhase('idle', performance.now())
    store?.requestRepaint()
  })
  await waitForSettledScene(page)

  // Toggle DPR 2 -> 1 via CDP (nudge width by 1px so headless Blink flushes its media-query state)
  // and verify resize-surface forwards dpr: 1 cleanly to the worker.
  const cdp = await context.newCDPSession(page)
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1279,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false
  })
  await page.waitForFunction(() => {
    const sent = Reflect.get(window, '__workerCommands') as Array<{ type: string; dpr?: number }>
    return sent.some((cmd) => cmd.type === 'resize-surface' && cmd.dpr === 1)
  })
  await waitForSettledScene(page)

  // Switch document color profile sRGB -> Display P3 -> sRGB and verify resolved canvasPresentation.
  const presentations = await page.evaluate(async () => {
    const store = window.openPencil?.getStore?.()
    if (!store) throw new Error('OpenPencil store not initialized')
    const initial = store.state.canvasPresentation
    const twoFrames = () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve())
        })
      })
    await store.setDocumentColorSpace('display-p3')
    await twoFrames()
    const p3 = store.state.canvasPresentation
    await store.setDocumentColorSpace('srgb')
    await twoFrames()
    const backToSrgb = store.state.canvasPresentation
    return { initial, p3, backToSrgb }
  })
  expect(presentations.initial).toBe('srgb')
  expect(['srgb', 'display-p3']).toContain(presentations.p3)
  expect(presentations.backToSrgb).toBe('srgb')

  await waitForSettledScene(page)
  canvas.assertNoErrors()
})
