import type { Editor, RenderVersions } from '@open-pencil/core'
import {
  canTransferCanvas,
  createCanvasWorkerHost,
  createWorkerSceneController,
  type CanvasWorkerHost,
  type WorkerLiveImageFrame,
  type WorkerPlaceholders,
  type WorkerSceneController,
  type WorkerTileMemory
} from '@open-pencil/core/canvas/worker'
import type { ColorProfile } from '@open-pencil/scene-graph'
import type { Vector } from '@open-pencil/scene-graph/primitives'
import { randomHex } from '@open-pencil/std/random'

import { supportsWideGamutPresentation } from '#vue/canvas/surface/color-space'
import { measureAndPinCanvas } from '#vue/canvas/surface/gl-surface'
import type { PresentingRenderer } from '#vue/canvas/surface/presented'
import type { WorkerLiveImageSink } from '#vue/canvas/surface/shader/playback'
import { createShaderRasterizer } from '#vue/canvas/surface/shader/rasterizer'
import type { UseCanvasOptions } from '#vue/canvas/surface/types'
import { nextFrame } from '#vue/shared/frame'

/** Outcome of attempting to start a canvas element on the Web Worker path. */
export type WorkerSurfaceStartOutcome = 'started' | 'fallback' | 'aborted'

/** Decides whether `useCanvas` should attempt Web Worker rendering for `options`. */
export function shouldUseCanvasWorker(
  options: Pick<UseCanvasOptions, 'layer' | 'preserveDrawingBuffer' | 'worker'> | undefined
): boolean {
  const mode = options?.worker ?? 'auto'
  if (mode === 'off') return false
  if (mode === 'always') return true
  return options?.layer === 'scene' && !options.preserveDrawingBuffer
}

function currentBaseURL(): string | undefined {
  return typeof location === 'undefined' ? undefined : location.href
}

/** Manages one worker-backed `OffscreenCanvas` surface beside the main-thread fallback. */
export function createWorkerCanvasSurface({
  editor,
  options,
  isDestroyed,
  shouldShowRulers,
  placeOrigin,
  reportPresented,
  getPlaceholders,
  getTileMemory,
  isWideGamutDisplay = supportsWideGamutPresentation,
  ensureLocalRenderer = true
}: {
  editor: Editor
  options: UseCanvasOptions | undefined
  isDestroyed: () => boolean
  shouldShowRulers: () => boolean
  placeOrigin: (origin: Vector) => void
  reportPresented: (renderer: PresentingRenderer, ackedVersions?: RenderVersions) => void
  getPlaceholders: () => WorkerPlaceholders
  getTileMemory: () => WorkerTileMemory
  isWideGamutDisplay?: () => boolean
  ensureLocalRenderer?: boolean
}) {
  let host: CanvasWorkerHost | null = null
  let controller: WorkerSceneController | null = null
  let stopWorkerErrors: (() => void) | null = null
  let presentation: ColorProfile | null = null
  let transferred = false
  let active = false
  let released = false
  let pendingResize = false
  let lastSuspended: boolean | null = null
  let bitmapUnsupported = false
  let lastWidth = 1
  let lastHeight = 1
  let lastDpr = 1

  function syncLatestPlaceholders(target: WorkerSceneController, sent: WorkerPlaceholders): void {
    const latest = getPlaceholders()
    if (
      latest.stickyPlaceholder === sent.stickyPlaceholder &&
      latest.connectorLabelPlaceholder === sent.connectorLabelPlaceholder
    ) {
      return
    }
    target.setPlaceholders(latest)
  }

  function teardown() {
    active = false
    pendingResize = false
    lastSuspended = null
    stopWorkerErrors?.()
    stopWorkerErrors = null
    controller?.dispose()
    controller = null
    host?.dispose()
    host = null
  }

  function reportPresentation(next: ColorProfile | null) {
    if (isDestroyed()) return
    presentation = next
    options?.onPresentation?.(next)
  }

  function completeAttach(
    canvas: HTMLCanvasElement,
    nextController: WorkerSceneController,
    resolved: ColorProfile,
    colorSpace: ColorProfile,
    wideGamut: boolean,
    placeholders: WorkerPlaceholders
  ) {
    reportPresentation(resolved)
    if (options?.layer !== 'overlays' && !editor.hasShaderRasterizer()) {
      editor.setShaderRasterizer(createShaderRasterizer())
    }
    active = true
    lastSuspended = false
    if (released) {
      nextController.release()
    } else {
      syncLatestPlaceholders(nextController, placeholders)
      canvas.dataset.ready = '1'
      flushDriftAfterMount(canvas, colorSpace, wideGamut)
    }
  }

  function flushDriftAfterMount(
    canvas: HTMLCanvasElement,
    mountedColorSpace: ColorProfile,
    mountedWideGamut: boolean
  ) {
    const currentDpr = canvas.ownerDocument.defaultView?.devicePixelRatio || lastDpr
    const drifted =
      pendingResize ||
      currentDpr !== lastDpr ||
      editor.graph.documentColorSpace !== mountedColorSpace ||
      isWideGamutDisplay() !== mountedWideGamut
    pendingResize = false
    if (drifted) resize(canvas)
  }

  async function start(canvas: HTMLCanvasElement): Promise<WorkerSurfaceStartOutcome> {
    if (!shouldUseCanvasWorker(options) || !canTransferCanvas(canvas)) {
      return 'fallback'
    }

    const candidateHost = createCanvasWorkerHost({
      workerFactory: options?.workerFactory,
      baseURL: currentBaseURL()
    })

    // Probe capability and worker CanvasKit boot BEFORE permanently transferring `<canvas>`.
    try {
      await candidateHost.bootstrap()
    } catch {
      candidateHost.dispose()
      return isDestroyed() ? 'aborted' : 'fallback'
    }

    if (isDestroyed()) {
      candidateHost.dispose()
      return 'aborted'
    }

    await nextFrame()
    if (isDestroyed()) {
      candidateHost.dispose()
      return 'aborted'
    }

    const measured = measureAndPinCanvas(canvas, editor, options?.onViewportResize)
    placeOrigin(measured.origin)
    lastWidth = measured.width
    lastHeight = measured.height
    lastDpr = measured.dpr

    let offscreen: OffscreenCanvas
    try {
      offscreen = canvas.transferControlToOffscreen()
    } catch {
      candidateHost.dispose()
      return 'fallback'
    }

    transferred = true
    canvas.dataset.renderThread = 'worker'
    host = candidateHost

    const documentId = `doc-${randomHex(8)}`
    const surfaceId = `surface-${randomHex(8)}`
    const placeholders = getPlaceholders()
    const nextController = createWorkerSceneController({
      host: candidateHost,
      editor,
      documentId,
      surfaceId,
      getRenderState: options?.getRenderState,
      shouldShowRulers,
      tracksSceneSettlement: options?.layer !== 'overlays',
      connectorLabelPlaceholder: placeholders.connectorLabelPlaceholder,
      ensureLocalRenderer,
      onFrameAck(ack, remoteRenderer) {
        if (isDestroyed() || !active || released) return
        options?.onFrame?.(ack.drawnView)
        reportPresented(remoteRenderer, {
          renderVersion: ack.renderVersion,
          sceneVersion: ack.sceneVersion
        })
      },
      onPresentation(nextPresentation) {
        if (isDestroyed()) return
        presentation = nextPresentation
        options?.onPresentation?.(nextPresentation)
      },
      onLiveImageFallback() {
        bitmapUnsupported = true
      }
    })
    controller = nextController
    stopWorkerErrors = candidateHost.onWorkerError((error) => {
      if (isDestroyed()) return
      if (!active) return
      canvas.dataset.surfaceError = 'webgl'
      teardown()
      options?.onFailed?.(error)
    })

    nextController.syncInitialDocument()

    const attachColorSpace = editor.graph.documentColorSpace
    const attachWideGamut = isWideGamutDisplay()
    try {
      const result = await nextController.attach({
        canvas: offscreen,
        width: measured.width,
        height: measured.height,
        dpr: measured.dpr,
        documentColorSpace: attachColorSpace,
        wideGamutDisplay: attachWideGamut,
        placeholders,
        memory: getTileMemory()
      })
      if (isDestroyed()) {
        teardown()
        return 'aborted'
      }
      completeAttach(
        canvas,
        nextController,
        result.presentation,
        attachColorSpace,
        attachWideGamut,
        placeholders
      )
      return 'started'
    } catch (error) {
      reportPresentation(null)
      canvas.dataset.surfaceError = 'webgl'
      teardown()
      throw error
    }
  }

  function renderNow() {
    if (!controller || !active || released || isDestroyed()) return
    const suspended = options?.shouldSuspendRender?.() === true
    lastSuspended = suspended
    controller.sendFrame(lastWidth, lastHeight, lastDpr, suspended)
  }

  function resize(canvas: HTMLCanvasElement) {
    if (isDestroyed() || released) return
    if (!controller || !active) {
      if (transferred) pendingResize = true
      return
    }
    pendingResize = false
    const measured = measureAndPinCanvas(canvas, editor, options?.onViewportResize)
    placeOrigin(measured.origin)
    lastWidth = measured.width
    lastHeight = measured.height
    lastDpr = measured.dpr
    controller.resize({
      width: measured.width,
      height: measured.height,
      dpr: measured.dpr,
      documentColorSpace: editor.graph.documentColorSpace,
      wideGamutDisplay: isWideGamutDisplay()
    })
    renderNow()
  }

  function setSuspended(suspended: boolean) {
    if (!controller || !active || released || isDestroyed()) return
    if (lastSuspended === suspended) return
    lastSuspended = suspended
    controller.setSuspended(suspended)
  }

  function setTileMemory(memory: WorkerTileMemory) {
    if (!controller || !active || released || isDestroyed()) return
    controller.setTileMemory(memory)
  }

  function setPlaceholders(placeholders: WorkerPlaceholders) {
    if (!controller || !active || isDestroyed()) return
    controller.setPlaceholders(placeholders)
  }

  function release(canvas: HTMLCanvasElement | null) {
    if (released) return
    released = true
    controller?.release()
    if (canvas) delete canvas.dataset.ready
  }

  const isLive = () => !isDestroyed() && !released && active

  async function restore(canvas: HTMLCanvasElement): Promise<boolean> {
    if (!released) return false
    released = false
    if (!controller || !isLive()) return false
    const measured = measureAndPinCanvas(canvas, editor, options?.onViewportResize)
    placeOrigin(measured.origin)
    lastWidth = measured.width
    lastHeight = measured.height
    lastDpr = measured.dpr
    const restoreColorSpace = editor.graph.documentColorSpace
    const restoreWideGamut = isWideGamutDisplay()
    const placeholders = getPlaceholders()
    try {
      const result = await controller.restore({
        width: measured.width,
        height: measured.height,
        dpr: measured.dpr,
        documentColorSpace: restoreColorSpace,
        wideGamutDisplay: restoreWideGamut,
        placeholders,
        memory: getTileMemory()
      })
      if (!isLive()) return false
      lastSuspended = false
      syncLatestPlaceholders(controller, placeholders)
      presentation = result.presentation
      options?.onPresentation?.(result.presentation)
      canvas.dataset.ready = '1'
      flushDriftAfterMount(canvas, restoreColorSpace, restoreWideGamut)
      return true
    } catch (error) {
      if (!isDestroyed()) {
        presentation = null
        options?.onPresentation?.(null)
        canvas.dataset.surfaceError = 'webgl'
        options?.onFailed?.(error)
      }
      return false
    }
  }

  const liveImageSink: WorkerLiveImageSink = {
    get supportsBitmap() {
      return !bitmapUnsupported
    },
    markBitmapUnsupported() {
      bitmapUnsupported = true
    },
    setLiveImage(hash: string, frame: WorkerLiveImageFrame | null, nodeIds: Iterable<string>) {
      if (!controller || !isLive()) {
        if (frame?.kind === 'bitmap') frame.bitmap.close()
        return false
      }
      return controller.setLiveImage(hash, frame, nodeIds)
    }
  }

  return {
    start,
    renderNow,
    resize,
    setSuspended,
    setTileMemory,
    setPlaceholders,
    release,
    restore,
    destroy: teardown,
    isActive: () => active,
    isTransferred: () => transferred,
    getPresentation: () => presentation,
    getLiveImageSink: () => (controller && isLive() ? liveImageSink : null)
  }
}
