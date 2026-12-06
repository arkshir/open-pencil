import type { Editor, RenderVersions } from '@open-pencil/core'
import {
  canTransferCanvas,
  createSharedCanvasWorkerPool,
  createWorkerSceneController,
  getSharedCanvasWorkerPool,
  type CanvasWorkerFactory,
  type SharedCanvasWorkerPool,
  type SharedWorkerDocumentLease,
  type WorkerLiveImageFrame,
  type WorkerPlaceholders,
  type WorkerSceneController,
  type WorkerTileMemory
} from '@open-pencil/core/canvas/worker'
import type { ColorProfile } from '@open-pencil/scene-graph'
import type { Vector } from '@open-pencil/scene-graph/primitives'
import { toError } from '@open-pencil/std/errors'
import { randomHex } from '@open-pencil/std/random'

import { supportsWideGamutPresentation } from '#vue/canvas/surface/color-space'
import { measureAndPinCanvas } from '#vue/canvas/surface/gl-surface'
import type { PresentingRenderer } from '#vue/canvas/surface/presented'
import type { WorkerLiveImageSink } from '#vue/canvas/surface/shader/playback'
import { createShaderRasterizer } from '#vue/canvas/surface/shader/rasterizer'
import type { UseCanvasOptions } from '#vue/canvas/surface/types'
import { nextFrame } from '#vue/shared/frame'

/** Outcome of attempting to start a canvas element on the Web Worker path. */
export type WorkerSurfaceStartOutcome = 'started' | 'fallback' | 'recovering' | 'aborted'

/** Decides whether `useCanvas` should attempt Web Worker rendering for `options`. */
export function shouldUseCanvasWorker(
  options: Pick<UseCanvasOptions, 'layer' | 'preserveDrawingBuffer' | 'worker'> | undefined
): boolean {
  const mode = options?.worker ?? 'auto'
  if (mode === 'off') return false
  if (mode === 'always') return true
  return options?.layer === 'scene' && !options.preserveDrawingBuffer
}

function tileMemoryChanged(a: WorkerTileMemory, b: WorkerTileMemory): boolean {
  return a.hidden !== b.hidden || a.deviceBytes !== b.deviceBytes
}

function placeholdersChanged(a: WorkerPlaceholders, b: WorkerPlaceholders): boolean {
  return (
    a.stickyPlaceholder !== b.stickyPlaceholder ||
    a.connectorLabelPlaceholder !== b.connectorLabelPlaceholder
  )
}

function currentBaseURL(): string | undefined {
  return typeof location === 'undefined' ? undefined : location.href
}

const factoryPools = new WeakMap<CanvasWorkerFactory, SharedCanvasWorkerPool>()

function resolveWorkerPool(options: UseCanvasOptions | undefined): SharedCanvasWorkerPool {
  const factory = options?.workerFactory
  if (!factory) return getSharedCanvasWorkerPool(currentBaseURL())
  let pool = factoryPools.get(factory)
  if (!pool) {
    pool = createSharedCanvasWorkerPool({
      workerFactory: factory,
      baseURL: currentBaseURL()
    })
    factoryPools.set(factory, pool)
  }
  return pool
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
  let pool: SharedCanvasWorkerPool | null = null
  let lease: SharedWorkerDocumentLease | null = null
  let controller: WorkerSceneController | null = null
  let stopPoolFailure: (() => void) | null = null
  let currentCanvas: HTMLCanvasElement | null = null
  let presentation: ColorProfile | null = null
  let transferred = false
  let active = false
  let attaching = false
  let restoring = false
  let released = false
  let forceMainThread = false
  let awaitingRemount = false
  let recoveryNotified = false
  let pendingResize = false
  let lastSuspended: boolean | null = null
  let bitmapUnsupported = false
  let lastWidth = 1
  let lastHeight = 1
  let lastDpr = 1

  function teardown() {
    active = false
    pendingResize = false
    lastSuspended = null
    stopPoolFailure?.()
    stopPoolFailure = null
    controller?.dispose()
    controller = null
    lease?.release()
    lease = null
    pool = null
  }

  function triggerRecovery(
    canvas: HTMLCanvasElement | null,
    error: unknown,
    fromStart: boolean
  ): 'recovering' | 'failed' {
    if (recoveryNotified) return awaitingRemount ? 'recovering' : 'failed'
    recoveryNotified = true
    forceMainThread = true
    transferred = false
    active = false
    released = false
    if (canvas) {
      delete canvas.dataset.ready
      canvas.dataset.surfaceError = 'webgl'
    }
    reportPresentation(null)
    const activePool = pool
    teardown()
    activePool?.fail(toError(error))
    if (options?.onWorkerRecovery) {
      awaitingRemount = true
      if (options.onWorkerRecovery(error) !== false) return 'recovering'
      awaitingRemount = false
    }
    if (!fromStart) options?.onFailed?.(error)
    return 'failed'
  }

  function reconcilePostMount(
    target: WorkerSceneController,
    sentMemory: WorkerTileMemory,
    sentPlaceholders: WorkerPlaceholders
  ) {
    const latestMemory = getTileMemory()
    if (tileMemoryChanged(sentMemory, latestMemory)) target.setTileMemory(latestMemory)
    const latestPlaceholders = getPlaceholders()
    if (placeholdersChanged(sentPlaceholders, latestPlaceholders)) {
      target.setPlaceholders(latestPlaceholders)
    }
  }

  async function probePool(
    canvas: HTMLCanvasElement
  ): Promise<SharedCanvasWorkerPool | 'fallback' | 'aborted'> {
    if (forceMainThread || !shouldUseCanvasWorker(options) || !canTransferCanvas(canvas)) {
      return 'fallback'
    }
    const candidatePool = resolveWorkerPool(options)
    if (candidatePool.isFailed()) {
      forceMainThread = true
      return 'fallback'
    }
    // Probe capability and worker CanvasKit boot BEFORE permanently transferring `<canvas>`.
    try {
      await candidatePool.bootstrap()
    } catch {
      return isDestroyed() ? 'aborted' : 'fallback'
    }
    if (isDestroyed()) return 'aborted'
    await nextFrame()
    if (isDestroyed()) return 'aborted'
    if (candidatePool.isFailed()) {
      forceMainThread = true
      return 'fallback'
    }
    return candidatePool
  }

  function reportPresentation(next: ColorProfile | null) {
    if (isDestroyed()) return
    presentation = next
    options?.onPresentation?.(next)
  }

  function finishMount(
    canvas: HTMLCanvasElement,
    target: WorkerSceneController,
    resolved: ColorProfile,
    colorSpace: ColorProfile,
    wideGamut: boolean,
    sentMemory: WorkerTileMemory,
    sentPlaceholders: WorkerPlaceholders
  ) {
    reportPresentation(resolved)
    if (options?.layer !== 'overlays' && !editor.hasShaderRasterizer()) {
      editor.setShaderRasterizer(createShaderRasterizer())
    }
    active = true
    lastSuspended = false
    if (released) {
      target.release()
      return
    }
    reconcilePostMount(target, sentMemory, sentPlaceholders)
    canvas.dataset.ready = '1'
    flushDriftAfterMount(canvas, colorSpace, wideGamut)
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
    const probed = await probePool(canvas)
    if (probed === 'fallback' || probed === 'aborted') return probed
    const candidatePool = probed

    const measured = measureAndPinCanvas(canvas, editor, options?.onViewportResize)
    placeOrigin(measured.origin)
    lastWidth = measured.width
    lastHeight = measured.height
    lastDpr = measured.dpr

    let offscreen: OffscreenCanvas
    try {
      offscreen = canvas.transferControlToOffscreen()
    } catch {
      return 'fallback'
    }

    currentCanvas = canvas
    transferred = true
    recoveryNotified = false
    canvas.dataset.renderThread = 'worker'
    pool = candidatePool

    const nextLease = candidatePool.acquireDocument(editor)
    lease = nextLease
    const placeholders = getPlaceholders()
    const initialMemory = getTileMemory()
    const nextController = createWorkerSceneController({
      host: nextLease.host,
      editor,
      documentId: nextLease.documentId,
      documentSync: nextLease.sync,
      surfaceId: `surface-${randomHex(8)}`,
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
        reportPresentation(nextPresentation)
      },
      onLiveImageFallback() {
        bitmapUnsupported = true
      },
      onError(error) {
        if (isDestroyed() || !active) return
        triggerRecovery(currentCanvas, error, false)
      }
    })
    controller = nextController
    stopPoolFailure = candidatePool.onFailure((error) => {
      if (isDestroyed() || attaching || restoring || (!active && !transferred)) return
      triggerRecovery(currentCanvas, error, false)
    })

    nextController.syncInitialDocument()

    attaching = true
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
        memory: initialMemory
      })
      if (isDestroyed()) {
        teardown()
        return 'aborted'
      }
      finishMount(
        canvas,
        nextController,
        result.presentation,
        attachColorSpace,
        attachWideGamut,
        initialMemory,
        placeholders
      )
      return 'started'
    } catch (error) {
      if (isDestroyed()) {
        teardown()
        candidatePool.fail(toError(error))
        return 'aborted'
      }
      if (triggerRecovery(canvas, error, true) === 'recovering') return 'recovering'
      throw error
    } finally {
      attaching = false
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
    const restorePlaceholders = getPlaceholders()
    const restoreMemory = getTileMemory()
    restoring = true
    try {
      const result = await controller.restore({
        width: measured.width,
        height: measured.height,
        dpr: measured.dpr,
        documentColorSpace: restoreColorSpace,
        wideGamutDisplay: restoreWideGamut,
        placeholders: restorePlaceholders,
        memory: restoreMemory
      })
      if (!isLive()) return false
      lastSuspended = false
      reconcilePostMount(controller, restoreMemory, restorePlaceholders)
      reportPresentation(result.presentation)
      canvas.dataset.ready = '1'
      flushDriftAfterMount(canvas, restoreColorSpace, restoreWideGamut)
      return true
    } catch (error) {
      if (!isDestroyed()) triggerRecovery(canvas, error, false)
      return false
    } finally {
      restoring = false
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
    isAwaitingRemount: () => awaitingRemount,
    consumeRemount: () => {
      awaitingRemount = false
      recoveryNotified = false
    },
    getPresentation: () => presentation,
    getLiveImageSink: () => (controller && isLive() ? liveImageSink : null)
  }
}
