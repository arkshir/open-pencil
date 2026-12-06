import type { Page } from '@playwright/test'

import type { Vector } from '@open-pencil/scene-graph/primitives'

/** Read freshly painted scene pixels in sRGB across both main-thread and worker scene canvases. */
export async function readScenePixels(page: Page, points: readonly Vector[]): Promise<number[][]> {
  const mainPixels = await page.evaluate((targets) => {
    const store = window.openPencil?.getStore?.()
    const renderer = store?.canvasRenderers.find((candidate) => candidate.tracksSceneSettlement)
    const source = document.querySelector<HTMLCanvasElement>(
      '[data-test-id="scene-canvas-element"]'
    )
    if (!store || !renderer || !source) throw new Error('Scene canvas unavailable')
    if (!renderer.ck) return null
    const copy = document.createElement('canvas')
    copy.width = source.width
    copy.height = source.height
    const context = copy.getContext('2d', { colorSpace: 'srgb' })
    if (!context) throw new Error('sRGB canvas unavailable')
    renderer.renderFromEditorState(
      store.state,
      store.graph,
      store.textEditor,
      renderer.viewportWidth,
      renderer.viewportHeight,
      false,
      'scene',
      true
    )
    context.drawImage(source, 0, 0)
    const pixels = targets.map(({ x, y }) => [
      ...context.getImageData(
        Math.floor(x * devicePixelRatio),
        Math.floor(y * devicePixelRatio),
        1,
        1
      ).data
    ])
    store.requestRepaint()
    return pixels
  }, points)
  if (mainPixels) return mainPixels

  const overlay = page.getByTestId('canvas-element')
  const previousVisibility = await overlay.evaluate((el) => {
    const prev = el.style.visibility
    el.style.visibility = 'hidden'
    return prev
  })
  let png: Buffer
  try {
    png = await page.getByTestId('scene-canvas-element').screenshot({ animations: 'disabled' })
  } finally {
    await overlay.evaluate((el, prev) => {
      el.style.visibility = prev
    }, previousVisibility)
  }

  return page.evaluate(
    async ({ bytes, targets }) => {
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(bytes)], { type: 'image/png' })
      )
      const copy = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = copy.getContext('2d', { colorSpace: 'srgb' })
      try {
        if (!context) throw new Error('sRGB canvas unavailable')
        context.drawImage(bitmap, 0, 0)
        return targets.map((pt) => {
          const sx = Math.floor(pt.x * devicePixelRatio)
          const sy = Math.floor(pt.y * devicePixelRatio)
          return Array.from(context.getImageData(sx, sy, 1, 1).data)
        })
      } finally {
        bitmap.close()
      }
    },
    { bytes: [...png], targets: points }
  )
}
