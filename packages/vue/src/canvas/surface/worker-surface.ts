import type { Editor, RenderVersions } from '@open-pencil/core'
import {
  canTransferCanvas,
  createSharedCanvasWorkerPool,
  createWorkerSceneController,
  getSharedCanvasWorkerPool,
  placeholdersEqual,
  type CanvasWorkerFactory,
  type SharedCanvasWorkerPool,
  type SharedWorkerDocumentLease,
  type WorkerLiveImageDelivery,
  type WorkerLiveImageFrame,
  type WorkerPlaceholders,
  type WorkerSceneController,
  type WorkerTileMemory
} from '@open-pencil/core/canvas/worker'
import type { ColorProfile } from '@open-pencil/scene-graph'
import type { Vector } from '@open-pencil/scene-graph/primitives'
import { toError } from '@open-pencil/std/errors'
import { randomHex } from '@open-pencil/std/random'
import { isDeadline } from '@open-pencil/std/timing'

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

function currentBaseURL(): string | undefined {
  return typeof location === 'undefined' ? undefined : location.href
}

interface FactoryPoolEntry {
  readonly pool: SharedCanvasWorkerPool
  refCount: number
}

interface WorkerPoolLease {
  readonly pool: SharedCanvasWorkerPool
  release(): void
}

const factoryPools = new WeakMap<CanvasWorkerFactory, FactoryPoolEntry>()

function acquireWorkerPool(options: UseCanvasOptions | undefined): WorkerPoolLease {
  const factory = options?.workerFactory
  if (!factory) {
    return {
      pool: getSharedCanvasWorkerPool(currentBaseURL()),
      release: () => undefined
    }
  }
  let entry = factoryPools.get(factory)
  if (!entry) {
    entry = {
      pool: createSharedCanvasWorkerPool({
        workerFactory: factory,
        baseURL: currentBaseURL()
      }),
      refCount: 0
    }
    factoryPools.set(factory, entry)
  }
  entry.refCount++
  const bound = entry
  let released = false
  return {
    pool: bound.pool,
    release() {
      if (released) return
      released = true
      bound.refCount--
      if (bound.refCount > 0) return
      // A failed pool already disposed its host/worker and font replication; retain the entry in
      // the WeakMap solely while its retry backoff cooldown is active so sibling mounts honor it.
      if (bound.pool.isFailed()) return
      if (factoryPools.get(factory) === bound) factoryPools.delete(factory)
      bound.pool.dispose()
    }
  }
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
  let poolLease: WorkerPoolLease | null = null
  let lease: SharedWorkerDocumentLease | null = null
  let controller: WorkerSceneController | null = null
  let stopPoolFailure: (() => void) | null = null
  const restoreListeners = new Set<() => void>()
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

  function notifyRestored() {
    for (const listener of Array.from(restoreListeners)) listener()
  }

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
    poolLease?.release()
    poolLease = null
  }

  function triggerRecovery(
    canvas: HTMLCanvasElement | null,
    error: unknown,
    fromStart: boolean,
    failPool: boolean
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
    const activeLease = poolLease
    poolLease = null
    teardown()
    // Fail the shared pool before releasing this surface's lease so sibling panes are notified
    // and custom-factory backoff entries stay intact during cooldown.
    if (failPool) activeLease?.pool.fail(toError(error))
    activeLease?.release()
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
    if (!placeholdersEqual(sentPlaceholders, latestPlaceholders)) {
      target.setPlaceholders(latestPlaceholders)
    }
  }

  async function probePool(
    canvas: HTMLCanvasElement
  ): Promise<WorkerPoolLease | 'fallback' | 'aborted'> {
    if (forceMainThread || !shouldUseCanvasWorker(options) || !canTransferCanvas(canvas)) {
      return 'fallback'
    }
    const candidateLease = acquireWorkerPool(options)
    const candidatePool = candidateLease.pool
    if (candidatePool.isFailed()) {
      candidateLease.release()
      forceMainThread = true
      return 'fallback'
    }
    // Probe capability and worker CanvasKit boot BEFORE permanently transferring `<canvas>`.
    try {
      await candidatePool.bootstrap()
    } catch {
      candidateLease.release()
      return isDestroyed() ? 'aborted' : 'fallback'
    }
    if (isDestroyed()) {
      candidateLease.release()
      return 'aborted'
    }
    await nextFrame()
    if (isDestroyed()) {
      candidateLease.release()
      return 'aborted'
    }
    if (candidatePool.isFailed()) {
      candidateLease.release()
      forceMainThread = true
      return 'fallback'
    }
    return candidateLease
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
    const candidateLease = probed
    const candidatePool = candidateLease.pool

    const measured = measureAndPinCanvas(canvas, editor, options?.onViewportResize)
    placeOrigin(measured.origin)
    lastWidth = measured.width
    lastHeight = measured.height
    lastDpr = measured.dpr

    let offscreen: OffscreenCanvas
    try {
      offscreen = canvas.transferControlToOffscreen()
    } catch {
      candidateLease.release()
      return 'fallback'
    }

    currentCanvas = canvas
    transferred = true
    recoveryNotified = false
    canvas.dataset.renderThread = 'worker'
    poolLease = candidateLease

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
      getOverlayRenderer: options?.getOverlayRenderer,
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
      onRestored() {
        if (!isDestroyed() && active && !released) notifyRestored()
      },
      onLiveImageFallback() {
        bitmapUnsupported = true
      },
      onError(error) {
        if (isDestroyed() || !active) return
        // Surface-scoped worker-error affects only this canvas; keep healthy sibling panes alive.
        triggerRecovery(currentCanvas, error, false, false)
      }
    })
    controller = nextController
    stopPoolFailure = candidatePool.onFailure((error) => {
      if (isDestroyed() || attaching || restoring || (!active && !transferred)) return
      triggerRecovery(currentCanvas, error, false, false)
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
      const unresponsive = isDeadline(error)
      if (isDestroyed()) {
        const activeLease = poolLease
        poolLease = null
        teardown()
        if (unresponsive) candidatePool.fail(toError(error))
        activeLease?.release()
        return 'aborted'
      }
      if (triggerRecovery(canvas, error, true, unresponsive) === 'recovering') return 'recovering'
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
      notifyRestored()
      return true
    } catch (error) {
      if (!isDestroyed()) triggerRecovery(canvas, error, false, isDeadline(error))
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
    setLiveImage(
      hash: string,
      frame: WorkerLiveImageFrame | null,
      nodeIds: Iterable<string>
    ): WorkerLiveImageDelivery {
      if (!controller || !isLive()) {
        if (frame?.kind === 'bitmap') frame.bitmap.close()
        return 'skipped'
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
    destroy: () => {
      restoreListeners.clear()
      teardown()
    },
    isActive: () => active,
    isTransferred: () => transferred,
    isAwaitingRemount: () => awaitingRemount,
    consumeRemount: () => {
      awaitingRemount = false
      recoveryNotified = false
    },
    onRestored: (listener: () => void) => {
      restoreListeners.add(listener)
      return () => {
        restoreListeners.delete(listener)
      }
    },
    getPresentation: () => presentation,
    getLiveImageSink: () => (controller && isLive() ? liveImageSink : null)
  }
}
