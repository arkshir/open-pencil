import type { CanvasKit } from '@open-pencil/canvaskit'
import { errorMessage } from '@open-pencil/std/errors'

import type { ImagePreviewDecoder } from '#core/canvas/images/previews'
import { SkiaRenderer } from '#core/canvas/renderer/skia'
import { previewSeconds } from '#core/editor/views/preview'
import { fontManager, type FontManager } from '#core/text/font/manager'

import {
  bindSurfaceContextLifecycle,
  disposeWorkerSurfaceRecord,
  isWebGLContextLost,
  postMountError,
  postMountReady,
  prepareSurfaceRestore,
  releaseMirroredDocument,
  resizeWorkerSurfaceGuarded,
  type MirroredDocumentRecord
} from './context-lifecycle'
import {
  applyPlaceholders,
  buildFrameAck,
  createWorkerSurfaceRecord,
  currentTimeOrigin,
  defaultCancelFrame,
  defaultLoadCanvasKit,
  defaultScheduleFrame,
  hasPendingTileWork,
  type WorkerSurfaceRecord
} from './defaults'
import { applyDocumentDeltaToSurfaces } from './deltas'
import { createWorkerFontSync, placeholdersEqual } from './fonts'
import { installWorkerImagePreviewDecoder } from './images'
import { closeWorkerLiveImageFrame } from './live-images'
import { hasActivePreviewMotion } from './motion'
import { bitmapDimensions, shouldEmitFrameAck, syncSurfaceDocumentColorSpace } from './presentation'
import { applyWorkerTransientPreviewCommand } from './previews'
import {
  parseWorkerCommand,
  type CanvasWorkerEndpoint,
  type WorkerCommand,
  type WorkerEvent,
  type WorkerRuntimeAssets,
  type WorkerSetLiveImageCommand,
  type WorkerTransientPreviewCommand
} from './protocol'
import { hydrateWorkerRenderState, restoreWorkerGraphSnapshot } from './snapshot'
import {
  createWebGL2WorkerSurfaceAllocator,
  type WorkerSurfaceAllocator
} from './surface-allocator'

/** Options for {@link createCanvasWorkerRuntime}. */
export interface CanvasWorkerRuntimeOptions {
  surfaceAllocator?: WorkerSurfaceAllocator
  loadCanvasKit?: (assets: WorkerRuntimeAssets) => Promise<CanvasKit>
  createImagePreviewDecoder?: () => ImagePreviewDecoder | null
  fonts?: FontManager
  scheduleFrame?: (callback: () => void) => number
  cancelFrame?: (handle: number) => void
  getTimeOrigin?: () => number
  onDispose?: () => void
}

/** Running worker runtime handle returned by {@link createCanvasWorkerRuntime}. */
export interface CanvasWorkerRuntime {
  dispose(): void
}

/**
 * Framework-neutral runtime handler attached inside the dedicated canvas render worker (or wired
 * directly to a loopback test port in headless Bun tests).
 */
export function createCanvasWorkerRuntime(
  endpoint: CanvasWorkerEndpoint,
  options: CanvasWorkerRuntimeOptions = {}
): CanvasWorkerRuntime {
  const surfaceAllocator = options.surfaceAllocator ?? createWebGL2WorkerSurfaceAllocator()
  const fonts = options.fonts ?? fontManager
  const loadCanvasKit = options.loadCanvasKit ?? ((assets) => defaultLoadCanvasKit(assets, fonts))
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame
  const cancelFrame = options.cancelFrame ?? defaultCancelFrame
  const getTimeOrigin = options.getTimeOrigin ?? currentTimeOrigin

  let ck: CanvasKit | null = null
  let bootstrapPromise: Promise<CanvasKit> | null = null
  let timeOriginOffsetMs = 0
  let disposed = false

  const documents = new Map<string, MirroredDocumentRecord>()
  const surfaces = new Map<string, WorkerSurfaceRecord>()
  const fontSync = createWorkerFontSync({
    fonts,
    documents,
    surfaces,
    scheduleRedraw: requestSurfaceFrame,
    isDisposed: () => disposed
  })

  function post(event: WorkerEvent): void {
    if (disposed) return
    endpoint.postMessage(event)
  }

  function cancelSurfaceFrame(record: WorkerSurfaceRecord): void {
    if (record.rafHandle === null) return
    cancelFrame(record.rafHandle)
    record.rafHandle = null
  }

  function requestSurfaceFrame(record: WorkerSurfaceRecord): void {
    if (
      disposed ||
      record.disposed ||
      record.suspended ||
      record.contextLost ||
      !record.renderer ||
      !record.latestRender ||
      record.rafHandle !== null
    ) {
      return
    }
    record.rafHandle = scheduleFrame(() => {
      record.rafHandle = null
      drawSurface(record)
    })
  }

  function drawSurface(record: WorkerSurfaceRecord): void {
    const renderer = record.renderer
    const pending = record.latestRender
    if (
      disposed ||
      record.disposed ||
      record.suspended ||
      record.contextLost ||
      !renderer ||
      !pending
    ) {
      return
    }

    const doc = documents.get(record.documentId)
    if (!doc || doc.revision < pending.documentRevision) {
      record.dirty = true
      return
    }

    const wasDirty = record.dirty
    record.dirty = false
    try {
      const frameNow = previewSeconds()
      const editorState = hydrateWorkerRenderState(pending.state, timeOriginOffsetMs)
      renderer.renderFromEditorState(
        editorState,
        doc.graph,
        null,
        pending.state.viewportWidth,
        pending.state.viewportHeight,
        pending.state.showRulers,
        'scene',
        pending.state.interactive,
        pending.state.dpr
      )
      const ack = buildFrameAck(
        record.surfaceId,
        doc.revision,
        pending.frameSequence,
        pending.state,
        renderer
      )
      const activeMotion = hasActivePreviewMotion(doc.graph, editorState, frameNow)
      if (shouldEmitFrameAck(record.lastAck, ack, wasDirty || activeMotion)) post(ack)
      record.lastAck = ack
      if (hasPendingTileWork(renderer, pending.state.interactive) || activeMotion) {
        requestSurfaceFrame(record)
      }
    } catch (error) {
      if (isWebGLContextLost(record.allocated?.glContext ?? null)) return
      post({
        type: 'worker-error',
        surfaceId: record.surfaceId,
        error: errorMessage(error)
      })
    }
  }

  function unmountSurface(record: WorkerSurfaceRecord): void {
    record.generation++
    cancelSurfaceFrame(record)
    const renderer = record.renderer
    const allocated = record.allocated
    record.renderer = null
    record.allocated = null
    record.lastAck = null
    record.previews.clear(renderer)
    record.liveImages.reset()
    if (renderer && !renderer.isDestroyed()) renderer.destroy()
    allocated?.releaseContext()
  }

  async function mountSurface(
    record: WorkerSurfaceRecord,
    requestId: number | null,
    width: number,
    height: number,
    dpr: number
  ): Promise<void> {
    unmountSurface(record)
    record.width = width
    record.height = height
    record.dpr = dpr
    const generation = record.generation
    record.pendingMountRequestId = requestId
    if (!ck) {
      postMountError(
        post,
        record,
        requestId,
        'CanvasKit is not bootstrapped inside the render worker'
      )
      return
    }
    const bitmap = bitmapDimensions(width, height, dpr)
    const allocated = surfaceAllocator.create(ck, {
      canvas: record.canvas,
      width: bitmap.width,
      height: bitmap.height,
      documentColorSpace: record.documentColorSpace,
      wideGamutDisplay: record.wideGamutDisplay
    })
    if (!allocated) {
      postMountError(post, record, requestId, 'WebGL2 surface is unavailable in the render worker')
      return
    }
    const renderer = new SkiaRenderer(ck, allocated.surface, allocated.glContext)
    const wakePreview = () => {
      record.dirty = true
      requestSurfaceFrame(record)
    }
    installWorkerImagePreviewDecoder(renderer, wakePreview, options.createImagePreviewDecoder)
    renderer.presentationColorSpace = allocated.presentation
    renderer.tracksSceneSettlement = true
    applyPlaceholders(renderer, record.placeholders)
    if (record.memory) renderer.tiledScene.setMemory(record.memory)
    if (record.profilerVisible) renderer.profiler.setVisible(true)
    const doc = documents.get(record.documentId)
    if (doc) record.previews.rebind(renderer, doc.graph)
    record.allocated = allocated
    record.renderer = renderer

    try {
      await renderer.loadFonts(() => {
        record.dirty = true
        requestSurfaceFrame(record)
      })
    } catch (error) {
      if (record.generation === generation) unmountSurface(record)
      if (!disposed && !record.disposed && record.generation === generation + 1) {
        postMountError(post, record, requestId, errorMessage(error))
      }
      return
    }

    if (disposed || record.disposed || record.generation !== generation) return
    postMountReady(post, record, requestId, allocated.presentation)
    if (record.latestRender) {
      record.dirty = true
      requestSurfaceFrame(record)
    }
  }

  async function handleBootstrap(
    requestId: number,
    assets: WorkerRuntimeAssets,
    mainTimeOrigin: number
  ): Promise<void> {
    const workerTimeOrigin = getTimeOrigin()
    timeOriginOffsetMs = mainTimeOrigin - workerTimeOrigin
    try {
      if (!bootstrapPromise) {
        const loading = loadCanvasKit(assets).then((loaded) => {
          ck = loaded
          return loaded
        })
        bootstrapPromise = loading
        loading.catch(() => {
          if (bootstrapPromise === loading) bootstrapPromise = null
        })
      }
      await bootstrapPromise
      post({ type: 'bootstrap-ready', requestId, workerTimeOrigin })
    } catch (error) {
      post({
        type: 'bootstrap-error',
        requestId,
        error: errorMessage(error)
      })
    }
  }

  function handleSetDocument(command: Extract<WorkerCommand, { type: 'set-document' }>): void {
    const graph = restoreWorkerGraphSnapshot(command.snapshot)
    fontSync.setDocumentBlocked(graph, command.blockedNodeIds)
    documents.set(command.documentId, {
      graph,
      revision: command.documentRevision,
      disposeWhenUnused: false
    })
    for (const record of surfaces.values()) {
      if (record.documentId !== command.documentId || !record.renderer) continue
      syncSurfaceDocumentColorSpace(ck, surfaceAllocator, record, graph.documentColorSpace, post)
      record.renderer.tiledScene.invalidateStructure()
      record.renderer.invalidateAllPictures()
      record.previews.rebind(record.renderer, graph)
      record.dirty = true
      if (record.latestRender && graph.getNode(record.latestRender.state.currentPageId)) {
        requestSurfaceFrame(record)
      }
    }
  }

  function handleAttachSurface(command: Extract<WorkerCommand, { type: 'attach-surface' }>): void {
    const existing = surfaces.get(command.surfaceId)
    if (existing) disposeWorkerSurfaceRecord(existing, unmountSurface)
    const record = createWorkerSurfaceRecord(command)
    bindSurfaceContextLifecycle(record, {
      isRuntimeDisposed: () => disposed,
      unmount: unmountSurface,
      remount: (target) => {
        void mountSurface(
          target,
          target.pendingMountRequestId,
          target.width,
          target.height,
          target.dpr
        )
      }
    })
    surfaces.set(command.surfaceId, record)
    void mountSurface(record, command.requestId, command.width, command.height, command.dpr)
  }

  function handleRestoreSurface(
    command: Extract<WorkerCommand, { type: 'restore-surface' }>
  ): void {
    const record = surfaces.get(command.surfaceId)
    if (!record || record.disposed) {
      post({
        type: 'surface-error',
        requestId: command.requestId,
        surfaceId: command.surfaceId,
        error: `Worker surface "${command.surfaceId}" cannot be restored because it is not retained`
      })
      return
    }
    prepareSurfaceRestore(record, command)
    void mountSurface(record, command.requestId, command.width, command.height, command.dpr)
  }

  function handleResizeSurface(command: Extract<WorkerCommand, { type: 'resize-surface' }>): void {
    const record = surfaces.get(command.surfaceId)
    if (record && resizeWorkerSurfaceGuarded(ck, surfaceAllocator, record, command, post)) {
      requestSurfaceFrame(record)
    }
  }

  function activeSurface(surfaceId: string): WorkerSurfaceRecord | null {
    const record = surfaces.get(surfaceId)
    return record && !record.disposed ? record : null
  }

  function handleDetachSurface(surfaceId: string): void {
    const record = surfaces.get(surfaceId)
    if (!record) return
    disposeWorkerSurfaceRecord(record, unmountSurface)
    surfaces.delete(surfaceId)
    if (documents.get(record.documentId)?.disposeWhenUnused) {
      releaseMirroredDocument(documents, surfaces.values(), record.documentId)
    }
  }

  function handleRender(command: Extract<WorkerCommand, { type: 'render' }>): void {
    const record = activeSurface(command.surfaceId)
    if (!record) return
    record.renderer?.tiledScene.cancelStaleJobs(
      command.state.navigation.generation,
      command.state.canvasVersion
    )
    record.latestRender = {
      documentRevision: command.documentRevision,
      frameSequence: command.frameSequence,
      state: command.state
    }
    if (command.suspended !== undefined) record.suspended = command.suspended
    record.dirty = true
    if (record.suspended) cancelSurfaceFrame(record)
    else requestSurfaceFrame(record)
  }

  function isPreviewAnimating(record: WorkerSurfaceRecord): boolean {
    const pending = record.latestRender
    const doc = pending ? documents.get(record.documentId) : undefined
    return Boolean(
      doc &&
      pending &&
      hasActivePreviewMotion(doc.graph, hydrateWorkerRenderState(pending.state, timeOriginOffsetMs))
    )
  }

  function handleSetSuspended(command: Extract<WorkerCommand, { type: 'set-suspended' }>): void {
    const record = activeSurface(command.surfaceId)
    if (!record) return
    record.suspended = command.suspended
    if (record.suspended) cancelSurfaceFrame(record)
    else if (
      record.dirty ||
      (record.renderer &&
        hasPendingTileWork(record.renderer, record.latestRender?.state.interactive)) ||
      isPreviewAnimating(record)
    ) {
      requestSurfaceFrame(record)
    }
  }

  function handleSetTileMemory(command: Extract<WorkerCommand, { type: 'set-tile-memory' }>): void {
    const record = activeSurface(command.surfaceId)
    if (!record) return
    record.memory = command.memory
    record.renderer?.tiledScene.setMemory(command.memory)
  }

  function handleSetPlaceholders(
    command: Extract<WorkerCommand, { type: 'set-placeholders' }>
  ): void {
    const record = activeSurface(command.surfaceId)
    if (!record || placeholdersEqual(record.placeholders, command.placeholders)) return
    record.placeholders = command.placeholders
    if (!record.renderer) return
    applyPlaceholders(record.renderer, command.placeholders)
    record.renderer.invalidateAllPictures()
    record.dirty = true
    requestSurfaceFrame(record)
  }

  function handlePreviewCommand(command: WorkerTransientPreviewCommand): void {
    const record = activeSurface(command.surfaceId)
    if (!record) return
    const graph = documents.get(record.documentId)?.graph ?? null
    if (applyWorkerTransientPreviewCommand(ck, record.previews, record.renderer, graph, command)) {
      record.dirty = true
      requestSurfaceFrame(record)
    }
  }

  function handleSetLiveImage(command: WorkerSetLiveImageCommand): void {
    const record = activeSurface(command.surfaceId)
    if (!record) {
      closeWorkerLiveImageFrame(command.frame)
      return
    }
    const graph = documents.get(record.documentId)?.graph ?? null
    const result = record.liveImages.apply(record.renderer, graph, command)
    if (result.bitmapUnsupported) {
      post({ type: 'live-image-fallback', surfaceId: record.surfaceId, hash: command.hash })
    }
    if (result.changed) {
      record.dirty = true
      requestSurfaceFrame(record)
    }
  }

  function handleSurfaceDynamicCommand(command: WorkerCommand): boolean {
    switch (command.type) {
      case 'set-transient-preview':
      case 'delete-transient-preview':
      case 'clear-transient-previews':
        handlePreviewCommand(command)
        return true
      case 'set-live-image':
        handleSetLiveImage(command)
        return true
      default:
        return false
    }
  }

  function handleDocumentCommand(command: WorkerCommand): boolean {
    switch (command.type) {
      case 'set-document':
        handleSetDocument(command)
        return true
      case 'apply-delta':
        applyDocumentDeltaToSurfaces(
          documents.get(command.documentId),
          surfaces.values(),
          command,
          requestSurfaceFrame
        )
        return true
      case 'dispose-document':
        releaseMirroredDocument(documents, surfaces.values(), command.documentId)
        return true
      default:
        return false
    }
  }

  function handleReleaseSurface(surfaceId: string): void {
    const record = activeSurface(surfaceId)
    if (!record) return
    record.released = true
    record.contextLost = false
    unmountSurface(record)
  }

  function handleCommand(command: WorkerCommand): void {
    if (
      handleDocumentCommand(command) ||
      fontSync.handleCommand(command) ||
      handleSurfaceDynamicCommand(command)
    ) {
      return
    }
    switch (command.type) {
      case 'bootstrap':
        void handleBootstrap(command.requestId, command.assets, command.mainTimeOrigin)
        return
      case 'attach-surface':
        handleAttachSurface(command)
        return
      case 'resize-surface':
        handleResizeSurface(command)
        return
      case 'release-surface':
        handleReleaseSurface(command.surfaceId)
        return
      case 'restore-surface':
        handleRestoreSurface(command)
        return
      case 'detach-surface':
        handleDetachSurface(command.surfaceId)
        return
      case 'render':
        handleRender(command)
        return
      case 'set-suspended':
        handleSetSuspended(command)
        return
      case 'set-tile-memory':
        handleSetTileMemory(command)
        return
      case 'set-placeholders':
        handleSetPlaceholders(command)
        return
      case 'set-profiler-visible': {
        const record = surfaces.get(command.surfaceId)
        if (!record) return
        record.profilerVisible = command.visible
        record.renderer?.profiler.setVisible(command.visible)
        return
      }
      case 'dispose':
        dispose()
        options.onDispose?.()
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    endpoint.onmessage = null
    for (const record of surfaces.values()) disposeWorkerSurfaceRecord(record, unmountSurface)
    surfaces.clear()
    for (const doc of documents.values()) doc.graph.images.clear()
    documents.clear()
  }

  endpoint.onmessage = (event: MessageEvent<unknown>) => {
    if (disposed) return
    const command = parseWorkerCommand(event.data)
    if (!command) {
      post({ type: 'worker-error', error: 'Invalid canvas worker command payload' })
      return
    }
    handleCommand(command)
  }
  endpoint.start?.()
  // Module workers with top-level `await` (e.g. WASM dependencies) can drain queued messages
  // before `self.onmessage` installs; announcing readiness lets the host re-send an in-flight
  // `bootstrap` command without requiring scripted test endpoints to emit this event.
  post({ type: 'worker-ready' })

  return { dispose }
}
