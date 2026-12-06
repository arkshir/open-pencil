import type { CanvasKit } from '@open-pencil/canvaskit'
import { errorMessage } from '@open-pencil/std/errors'

import type { ImagePreviewDecoder } from '#core/canvas/images/previews'
import { NOTO_COLOR_EMOJI_FAMILY } from '#core/text/emoji'
import { fontManager, type FontManager } from '#core/text/font/manager'

import {
  bindSurfaceContextLifecycle,
  disposeWorkerSurfaceRecord,
  isWebGLContextLost,
  mountWorkerSurface,
  prepareSurfaceRestore,
  releaseMirroredDocument,
  resizeWorkerSurfaceGuarded,
  syncSurfacesAfterDocumentReplace,
  unmountWorkerSurface,
  type MirroredDocumentRecord
} from './context-lifecycle'
import {
  applyPlaceholders,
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
import { closeWorkerLiveImageFrame } from './live-images'
import { hasActivePreviewMotion } from './motion'
import { shouldEmitFrameAck } from './presentation'
import { applyWorkerTransientPreviewCommand } from './previews'
import {
  parseWorkerCommand,
  type CanvasWorkerEndpoint,
  type WorkerCommand,
  type WorkerEvent,
  type WorkerRuntimeAssets
} from './protocol'
import { hydrateWorkerRenderState, restoreWorkerGraphSnapshot } from './snapshot'
import {
  createWebGL2WorkerSurfaceAllocator,
  type WorkerSurfaceAllocator
} from './surface-allocator'
import { renderWorkerSurfaceFrame } from './telemetry'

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
  let emojiFontRequested = false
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

  function requestEmojiFont(): void {
    if (disposed || emojiFontRequested || fonts.isLoaded(NOTO_COLOR_EMOJI_FAMILY)) return
    emojiFontRequested = true
    post({ type: 'request-emoji-font' })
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
      const { ack, activeMotion } = renderWorkerSurfaceFrame({
        surfaceId: record.surfaceId,
        documentRevision: doc.revision,
        frameSequence: pending.frameSequence,
        state: pending.state,
        renderer,
        graph: doc.graph,
        timeOriginOffsetMs
      })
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
    unmountWorkerSurface(record, cancelSurfaceFrame)
  }

  function mountSurface(
    record: WorkerSurfaceRecord,
    requestId: number | null,
    width: number,
    height: number,
    dpr: number
  ): Promise<void> {
    return mountWorkerSurface({
      ck,
      allocator: surfaceAllocator,
      record,
      requestId,
      width,
      height,
      dpr,
      graph: documents.get(record.documentId)?.graph ?? null,
      isRuntimeDisposed: () => disposed,
      unmount: unmountSurface,
      scheduleRedraw: requestSurfaceFrame,
      post,
      onEmojiFontNeeded: requestEmojiFont,
      createImagePreviewDecoder: options.createImagePreviewDecoder
    })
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
    syncSurfacesAfterDocumentReplace({
      ck,
      allocator: surfaceAllocator,
      surfaces: surfaces.values(),
      documentId: command.documentId,
      graph,
      post,
      scheduleRedraw: requestSurfaceFrame
    })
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

  function handleSurfaceDynamicCommand(command: WorkerCommand): boolean {
    if (
      command.type === 'set-transient-preview' ||
      command.type === 'delete-transient-preview' ||
      command.type === 'clear-transient-previews'
    ) {
      const record = activeSurface(command.surfaceId)
      const graph = record ? (documents.get(record.documentId)?.graph ?? null) : null
      if (
        record &&
        applyWorkerTransientPreviewCommand(ck, record.previews, record.renderer, graph, command)
      ) {
        record.dirty = true
        requestSurfaceFrame(record)
      }
      return true
    }
    if (command.type === 'set-live-image') {
      const record = activeSurface(command.surfaceId)
      if (!record) {
        closeWorkerLiveImageFrame(command.frame)
        return true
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
      return true
    }
    return false
  }

  function handleDocumentCommand(command: WorkerCommand): boolean {
    if (command.type === 'set-document') {
      handleSetDocument(command)
      return true
    }
    if (command.type === 'apply-delta') {
      applyDocumentDeltaToSurfaces(
        documents.get(command.documentId),
        surfaces.values(),
        command,
        requestSurfaceFrame
      )
      return true
    }
    if (command.type === 'dispose-document') {
      releaseMirroredDocument(documents, surfaces.values(), command.documentId)
      return true
    }
    return false
  }

  function handleSetProfilerVisible(surfaceId: string, visible: boolean): void {
    const record = surfaces.get(surfaceId)
    if (!record) return
    record.profilerVisible = visible
    record.renderer?.profiler.setVisible(visible)
    if (visible && record.renderer && record.latestRender) {
      record.dirty = true
      requestSurfaceFrame(record)
    }
  }

  function handleSurfaceLifecycleCommand(command: WorkerCommand): boolean {
    switch (command.type) {
      case 'attach-surface':
        handleAttachSurface(command)
        return true
      case 'resize-surface': {
        const record = surfaces.get(command.surfaceId)
        if (record && resizeWorkerSurfaceGuarded(ck, surfaceAllocator, record, command, post)) {
          requestSurfaceFrame(record)
        }
        return true
      }
      case 'release-surface': {
        const record = activeSurface(command.surfaceId)
        if (record) {
          record.released = true
          record.contextLost = false
          unmountSurface(record)
        }
        return true
      }
      case 'restore-surface':
        handleRestoreSurface(command)
        return true
      case 'detach-surface':
        handleDetachSurface(command.surfaceId)
        return true
      default:
        return false
    }
  }

  function handleCommand(command: WorkerCommand): void {
    if (
      handleDocumentCommand(command) ||
      fontSync.handleCommand(command) ||
      handleSurfaceDynamicCommand(command) ||
      handleSurfaceLifecycleCommand(command)
    ) {
      return
    }
    switch (command.type) {
      case 'bootstrap':
        void handleBootstrap(command.requestId, command.assets, command.mainTimeOrigin)
        return
      case 'render':
        handleRender(command)
        return
      case 'set-suspended':
        handleSetSuspended(command)
        return
      case 'set-tile-memory': {
        const record = activeSurface(command.surfaceId)
        if (record) {
          record.memory = command.memory
          record.renderer?.tiledScene.setMemory(command.memory)
        }
        return
      }
      case 'set-placeholders':
        handleSetPlaceholders(command)
        return
      case 'set-profiler-visible':
        handleSetProfilerVisible(command.surfaceId, command.visible)
        return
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
