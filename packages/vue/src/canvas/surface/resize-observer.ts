import { useDevicePixelRatio, useResizeObserver } from '@vueuse/core'
import { watch, type Ref } from 'vue'

type ResizeObserverOptions = {
  canvasRef: Ref<HTMLCanvasElement | null>
  isReady: () => boolean
  resizeCanvas: (canvas: HTMLCanvasElement) => void
}

export function useCanvasResizeObserver({
  canvasRef,
  isReady,
  resizeCanvas
}: ResizeObserverOptions) {
  let resizeRaf = 0

  function cancelResize() {
    cancelAnimationFrame(resizeRaf)
    resizeRaf = 0
  }

  function scheduleResize() {
    const canvas = canvasRef.value
    if (!canvas || !isReady() || resizeRaf) return
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0
      resizeCanvas(canvas)
    })
  }

  const ownerWindow = canvasRef.value?.ownerDocument.defaultView ?? undefined
  const windowOption = ownerWindow ? { window: ownerWindow } : undefined
  // The canvas holds a size pinned to whole pixels, so its container tells when the page resizes.
  useResizeObserver([canvasRef, () => canvasRef.value?.parentElement], scheduleResize, windowOption)
  // A move to a screen with another pixel ratio leaves the box as it was, so no resize reports it;
  // the bitmap is sized for the new ratio here instead of being stretched.
  const { pixelRatio } = useDevicePixelRatio(windowOption)
  watch(pixelRatio, scheduleResize)

  return { cancelResize }
}
