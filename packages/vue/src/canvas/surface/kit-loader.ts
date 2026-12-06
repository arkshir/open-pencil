import { whenever } from '@vueuse/core'
import { onScopeDispose } from 'vue'
import type { Ref } from 'vue'

import type { CanvasKit } from '@open-pencil/canvaskit'
import { getCanvasKit } from '@open-pencil/core/canvaskit'

import type { WorkerSurfaceStartOutcome } from '#vue/canvas/surface/worker-surface'
import { nextFrame } from '#vue/shared/frame'

type CanvasKitLoaderOptions = {
  canvasRef: Ref<HTMLCanvasElement | null>
  lifecycle: { destroyed: boolean }
  setCanvasKit: (ck: CanvasKit | null) => void
  /** Attempts worker-backed initialization before `getCanvasKit` / main-thread fallback. */
  startWorker?: (canvas: HTMLCanvasElement) => Promise<WorkerSurfaceStartOutcome>
  /** Whether a surface the canvas can draw on was made. */
  createSurface: (canvas: HTMLCanvasElement) => boolean
  loadFonts: () => Promise<unknown> | undefined
  renderNow: () => void
  onReady?: () => void
  onFailed?: (error: unknown) => void
}

export function useCanvasKitLoader({
  canvasRef,
  lifecycle,
  setCanvasKit,
  startWorker,
  createSurface,
  loadFonts,
  renderNow,
  onReady,
  onFailed
}: CanvasKitLoaderOptions) {
  const isDestroyed = () => lifecycle.destroyed

  async function init() {
    const canvas = canvasRef.value
    if (!canvas || isDestroyed()) return

    if (startWorker) {
      const outcome = await startWorker(canvas)
      if (outcome === 'aborted' || isDestroyed()) return
      if (outcome === 'started') {
        renderNow()
        onReady?.()
        return
      }
    }

    canvas.dataset.renderThread = 'main'
    setCanvasKit(await getCanvasKit())
    if (isDestroyed()) return

    await nextFrame()
    if (isDestroyed()) return
    if (!createSurface(canvas)) throw new Error('WebGL is unavailable, so the canvas cannot draw')
    await loadFonts()
    if (isDestroyed()) return
    renderNow()
    onReady?.()
  }

  // Start once there is a canvas: a CanvasSurface child hands its element over after the
  // root has mounted, so waiting for mount alone would find none.
  whenever(
    canvasRef,
    () =>
      void init().catch((error: unknown) => {
        if (!onFailed) throw error
        if (!isDestroyed()) onFailed(error)
      }),
    { once: true, flush: 'post', immediate: true }
  )

  onScopeDispose(() => {
    lifecycle.destroyed = true
  })
}
