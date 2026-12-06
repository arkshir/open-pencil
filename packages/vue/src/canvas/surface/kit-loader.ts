import { onScopeDispose, watch } from 'vue'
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
  /** Allows re-initializing when the host swaps `canvasRef` to recover from a post-transfer worker failure. */
  shouldReinitOnCanvasSwap?: () => boolean
  /** Clears pending remount state once a replacement `<canvas>` begins initializing. */
  onCanvasSwapReinit?: () => void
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
  shouldReinitOnCanvasSwap,
  onCanvasSwapReinit,
  createSurface,
  loadFonts,
  renderNow,
  onReady,
  onFailed
}: CanvasKitLoaderOptions) {
  const isDestroyed = () => lifecycle.destroyed
  let initializedCanvas: HTMLCanvasElement | null = null
  let initGeneration = 0

  async function init(canvas: HTMLCanvasElement, generation: number) {
    const isStale = () => generation !== initGeneration || isDestroyed()
    if (isStale()) return

    if (startWorker) {
      const outcome = await startWorker(canvas)
      if (outcome === 'aborted' || outcome === 'recovering' || isStale()) return
      if (outcome === 'started') {
        renderNow()
        onReady?.()
        return
      }
    }

    canvas.dataset.renderThread = 'main'
    setCanvasKit(await getCanvasKit())
    if (isStale()) return

    await nextFrame()
    if (isStale()) return
    if (!createSurface(canvas)) throw new Error('WebGL is unavailable, so the canvas cannot draw')
    await loadFonts()
    if (isStale()) return
    renderNow()
    onReady?.()
  }

  // Start once there is a canvas (a CanvasSurface child hands its element over after the root has
  // mounted), and re-run only when a host swaps in a fresh keyed `<canvas>` after worker failure.
  watch(
    canvasRef,
    (canvas) => {
      if (!canvas || isDestroyed()) return
      if (initializedCanvas === null) {
        initializedCanvas = canvas
      } else if (canvas !== initializedCanvas && shouldReinitOnCanvasSwap?.()) {
        initializedCanvas = canvas
        onCanvasSwapReinit?.()
      } else {
        return
      }
      const generation = ++initGeneration
      void init(canvas, generation).catch((error: unknown) => {
        if (generation !== initGeneration || isDestroyed()) return
        if (!onFailed) throw error
        onFailed(error)
      })
    },
    { flush: 'post', immediate: true }
  )

  onScopeDispose(() => {
    lifecycle.destroyed = true
  })
}
