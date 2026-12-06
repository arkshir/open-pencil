import type { ColorProfile } from '@open-pencil/scene-graph'

import type { TransientCanvasPreview } from '#core/canvas/renderer/transient-previews'
import type { Editor } from '#core/editor'
import type { CanvasRenderer } from '#core/editor/renderers'
import type { EditorState } from '#core/editor/types'
import type { FontManager } from '#core/text/font/manager'

import { createWorkerDocumentSync, type WorkerDocumentSync } from './document-sync'
import type {
  CanvasWorkerHost,
  WorkerAttachSurfaceParams,
  WorkerLiveImageDelivery,
  WorkerResizeSurfaceParams,
  WorkerRestoreSurfaceParams
} from './host'
import { closeWorkerLiveImageFrame } from './live-images'
import { serializeTransientPreviewPicture } from './previews'
import type {
  WorkerFrameAck,
  WorkerLiveImageFrame,
  WorkerPlaceholders,
  WorkerTileMemory
} from './protocol'
import { createRemoteSceneRenderer, type RemoteSceneRendererHandle } from './remote-renderer'
import { captureWorkerRenderState } from './snapshot'
import {
  emitAlignedWorkerTelemetry,
  fallbackRemoteSceneMetrics,
  syncRemoteSceneProfilerMetrics
} from './telemetry'

export type { WorkerDocumentSync } from './document-sync'

/** Options for {@link createWorkerSceneController}. */
export interface WorkerSceneControllerOptions {
  host: CanvasWorkerHost
  editor: Editor
  documentId: string
  /** Optional shared mirror coordinator; when provided, `ownsDocument` defaults to `false`. */
  documentSync?: WorkerDocumentSync
  surfaceId: string
  fonts?: FontManager
  getRenderState?: () => EditorState
  /** Returns the matching pane's local overlay renderer so profiler HUD metrics stay pane-scoped. */
  getOverlayRenderer?: () => CanvasRenderer | null
  shouldShowRulers: () => boolean
  tracksSceneSettlement?: boolean
  connectorLabelPlaceholder?: string | null
  /** Calls `editor.ensureLocalRenderer()` after attach when no local renderer is present. */
  ensureLocalRenderer?: boolean
  /** Disposes `documentId` in the worker on teardown (set `false` for shared ref-counted mirrors). */
  ownsDocument?: boolean
  onFrameAck?: (ack: WorkerFrameAck, renderer: RemoteSceneRendererHandle) => void
  onPresentation?: (presentation: ColorProfile | null) => void
  /** Invoked after a WebGL context-loss restore remounts the surface inside the worker. */
  onRestored?: (presentation: ColorProfile) => void
  onLiveImageFallback?: (hash: string) => void
  onError?: (error: Error) => void
}

/** Connects an `Editor` instance to a single surface on a {@link CanvasWorkerHost}. */
export interface WorkerSceneController {
  readonly remoteRenderer: RemoteSceneRendererHandle
  syncInitialDocument(): void
  attach(
    params: Omit<WorkerAttachSurfaceParams, 'surfaceId' | 'documentId'>
  ): Promise<{ presentation: ColorProfile }>
  restore(
    params: Omit<WorkerRestoreSurfaceParams, 'surfaceId'>
  ): Promise<{ presentation: ColorProfile }>
  resize(params: Omit<WorkerResizeSurfaceParams, 'surfaceId'>): void
  sendFrame(viewportWidth: number, viewportHeight: number, dpr: number, suspended?: boolean): void
  setSuspended(suspended: boolean): void
  setTileMemory(memory: WorkerTileMemory): void
  setPlaceholders(placeholders: WorkerPlaceholders): void
  setLiveImage(
    hash: string,
    frame: WorkerLiveImageFrame | null,
    nodeIds?: Iterable<string>
  ): WorkerLiveImageDelivery
  release(): void
  dispose(): void
}

/**
 * Coordinates snapshot syncing, `graph:replaced` full resync, remote renderer registration,
 * revision/frame-sequence accounting, and stale-ack filtering for one worker-backed scene surface.
 */
export function createWorkerSceneController(
  options: WorkerSceneControllerOptions
): WorkerSceneController {
  const { host, editor, documentId, surfaceId, shouldShowRulers, getOverlayRenderer } = options
  const ownsDocument = options.ownsDocument ?? !options.documentSync

  let documentRevision = 0
  let frameSequence = 0
  let hasSurface = false
  let attached = false
  let released = false
  let disposed = false

  function syncProfilerMetrics(metrics: typeof remoteRenderer.profiler.latestMetrics): void {
    if (getOverlayRenderer) {
      syncRemoteSceneProfilerMetrics(editor.canvasRenderers, metrics, getOverlayRenderer())
      return
    }
    syncRemoteSceneProfilerMetrics(editor.canvasRenderers, metrics)
  }

  function clearProfilerMetrics(): void {
    if (getOverlayRenderer) {
      syncRemoteSceneProfilerMetrics(editor.canvasRenderers, null, getOverlayRenderer())
      return
    }
    syncRemoteSceneProfilerMetrics(
      editor.canvasRenderers,
      fallbackRemoteSceneMetrics(editor.canvasRenderers)
    )
  }

  function syncPreviewToWorker(id: string, preview: TransientCanvasPreview): void {
    if (!attached || released || disposed || preview.graph !== editor.graph) return
    const bytes = serializeTransientPreviewPicture(preview)
    if (!bytes) return
    host.setTransientPreview({
      surfaceId,
      id,
      pageId: preview.pageId,
      bytes,
      replaceId: preview.replaceId,
      insertIndex: preview.insertIndex
    })
  }

  function resyncActivePreviews(): void {
    for (const [id, preview] of remoteRenderer.transientPreviews) {
      if (preview.graph === editor.graph) syncPreviewToWorker(id, preview)
    }
  }

  function pruneStaleTransientPreviews(): void {
    if (!attached || released) return
    for (const [id, preview] of remoteRenderer.transientPreviews) {
      if (preview.graph !== editor.graph) host.deleteTransientPreview(surfaceId, id)
    }
  }

  let ownedSync: ReturnType<typeof createWorkerDocumentSync> | null = null
  const sync: WorkerDocumentSync =
    options.documentSync ??
    (ownedSync = createWorkerDocumentSync({
      host,
      editor,
      documentId,
      fonts: options.fonts,
      isLive: () => !disposed,
      shouldSyncOnGraphReplaced: () => hasSurface || documentRevision > 0,
      onBeforeGraphReplaced: pruneStaleTransientPreviews
    }))

  const remoteRenderer = createRemoteSceneRenderer({
    surfaceId,
    tracksSceneSettlement: options.tracksSceneSettlement ?? true,
    connectorLabelPlaceholder: options.connectorLabelPlaceholder ?? null,
    onProfilerVisibilityChange: (visible) => {
      if (attached && !disposed) host.setProfilerVisible(surfaceId, visible)
    },
    onForgetImage: (hash) => sync.markForgottenImage(hash),
    onRedrawNode: (nodeId) => sync.markRedrawNode(nodeId),
    onTransientPreviewSet: syncPreviewToWorker,
    onTransientPreviewDelete: (id) => {
      if (attached && !released && !disposed) host.deleteTransientPreview(surfaceId, id)
    },
    onTransientPreviewClear: () => {
      if (attached && !released && !disposed) host.clearTransientPreviews(surfaceId)
    }
  })

  function syncSnapshotNow(): void {
    if (disposed) return
    documentRevision = sync.ensureSynced()
    remoteRenderer.markRevisionSent(documentRevision)
  }

  function flushDocumentSync(): void {
    if (disposed) return
    documentRevision = sync.flush()
  }

  const stopDocumentSync = sync.subscribe(
    (revision) => {
      if (disposed) return
      documentRevision = revision
      remoteRenderer.markRevisionSent(revision)
    },
    () => {
      if (!disposed && attached && !released) remoteRenderer.markPending()
    }
  )

  const stopGraphReplaced = options.documentSync
    ? editor.onEditorEvent('graph:replaced', () => {
        if (!disposed && (hasSurface || documentRevision > 0)) pruneStaleTransientPreviews()
      })
    : null

  const stopNavigationChanged = editor.onEditorEvent(
    'navigation:changed',
    (navigation, previous) => {
      if (disposed || !attached || released) return
      if (navigation.phase === 'idle' && previous.phase !== 'idle') {
        remoteRenderer.markPending()
      }
    }
  )

  const stopRenderRequested = editor.onEditorEvent('render:requested', () => {
    if (disposed || !attached || released) return
    if (sync.scheduleIfDirty()) remoteRenderer.markPending()
  })

  const stopSurfaceEvents = host.onSurfaceEvent(surfaceId, {
    onFrameAck(ack) {
      if (disposed || !attached || released) return
      if (ack.telemetry) {
        emitAlignedWorkerTelemetry(ack.telemetry, host.getTimeOriginOffsetMs(), {
          alwaysMark: remoteRenderer.profiler.hudVisible
        })
      }
      if (!remoteRenderer.applyFrameAck(ack)) return
      if (ack.telemetry) syncProfilerMetrics(remoteRenderer.profiler.latestMetrics)
      options.onFrameAck?.(ack, remoteRenderer)
    },
    onPresentation(presentation) {
      if (disposed) return
      options.onPresentation?.(presentation)
    },
    onRestored(presentation) {
      if (disposed || !attached || released) return
      resyncActivePreviews()
      options.onRestored?.(presentation)
    },
    onLiveImageFallback(hash) {
      if (disposed) return
      options.onLiveImageFallback?.(hash)
    },
    onError(error) {
      if (disposed) return
      options.onError?.(error)
    }
  })

  function syncInitialDocument(): void {
    syncSnapshotNow()
  }

  async function attach(
    params: Omit<WorkerAttachSurfaceParams, 'surfaceId' | 'documentId'>
  ): Promise<{ presentation: ColorProfile }> {
    if (documentRevision === 0) syncSnapshotNow()
    const result = await host.attachSurface({
      ...params,
      surfaceId,
      documentId
    })
    if (disposed) {
      host.detachSurface(surfaceId)
      return result
    }
    hasSurface = true
    attached = true
    released = false
    if (
      !remoteRenderer.profiler.hudVisible &&
      editor.canvasRenderers.some((renderer) => renderer.profiler.hudVisible)
    ) {
      remoteRenderer.profiler.setVisible(true)
    } else if (remoteRenderer.profiler.hudVisible) {
      host.setProfilerVisible(surfaceId, true)
    }
    editor.addRemoteCanvasRenderer(remoteRenderer)
    if (options.ensureLocalRenderer !== false && !editor.renderer) {
      void editor.ensureLocalRenderer().catch(() => undefined)
    }
    return result
  }

  async function restore(
    params: Omit<WorkerRestoreSurfaceParams, 'surfaceId'>
  ): Promise<{ presentation: ColorProfile }> {
    if (params.placeholders) {
      remoteRenderer.connectorLabelPlaceholder = params.placeholders.connectorLabelPlaceholder
    }
    const result = await host.restoreSurface({
      ...params,
      surfaceId
    })
    if (disposed) {
      host.detachSurface(surfaceId)
      return result
    }
    attached = true
    released = false
    host.setProfilerVisible(surfaceId, remoteRenderer.profiler.hudVisible)
    flushDocumentSync()
    resyncActivePreviews()
    editor.addRemoteCanvasRenderer(remoteRenderer)
    if (options.ensureLocalRenderer !== false && !editor.renderer) {
      void editor.ensureLocalRenderer().catch(() => undefined)
    }
    return result
  }

  function resize(params: Omit<WorkerResizeSurfaceParams, 'surfaceId'>): void {
    if (disposed || !attached || released) return
    host.resizeSurface({ ...params, surfaceId })
  }

  function sendFrame(
    viewportWidth: number,
    viewportHeight: number,
    dpr: number,
    suspended?: boolean
  ): void {
    if (disposed || !attached || released) return
    flushDocumentSync()
    const view = options.getRenderState?.() ?? editor.state
    const state = captureWorkerRenderState(view, {
      viewportWidth,
      viewportHeight,
      dpr,
      showRulers: shouldShowRulers(),
      interactive: editor.isInteractiveEditing(),
      timeOriginOffsetMs: host.getTimeOriginOffsetMs()
    })
    frameSequence++
    remoteRenderer.markFrameSent({
      documentRevision,
      frameSequence,
      navigationGeneration: state.navigation.generation,
      pageId: state.currentPageId
    })
    host.render({
      surfaceId,
      documentRevision,
      frameSequence,
      state,
      suspended
    })
  }

  function setSuspended(suspended: boolean): void {
    if (disposed || !attached || released) return
    host.setSuspended(surfaceId, suspended)
  }

  function setTileMemory(memory: WorkerTileMemory): void {
    if (disposed || !attached || released) return
    host.setTileMemory(surfaceId, memory)
  }

  function setPlaceholders(placeholders: WorkerPlaceholders): void {
    remoteRenderer.connectorLabelPlaceholder = placeholders.connectorLabelPlaceholder
    if (disposed || !attached || released) return
    host.setPlaceholders(surfaceId, placeholders)
  }

  function setLiveImage(
    hash: string,
    frame: WorkerLiveImageFrame | null,
    nodeIds: Iterable<string> = []
  ): WorkerLiveImageDelivery {
    if (disposed || !attached || released) {
      closeWorkerLiveImageFrame(frame)
      return 'skipped'
    }
    return host.setLiveImage({ surfaceId, hash, nodeIds: [...nodeIds], frame })
  }

  function release(): void {
    if (disposed || !hasSurface || released) return
    released = true
    attached = false
    editor.removeRemoteCanvasRenderer(remoteRenderer)
    remoteRenderer.reset()
    clearProfilerMetrics()
    host.releaseSurface(surfaceId)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    stopDocumentSync()
    ownedSync?.dispose()
    stopGraphReplaced?.()
    stopNavigationChanged()
    stopRenderRequested()
    stopSurfaceEvents()
    if (attached) {
      attached = false
      editor.removeRemoteCanvasRenderer(remoteRenderer)
    }
    remoteRenderer.reset()
    clearProfilerMetrics()
    if (hasSurface) {
      hasSurface = false
      host.detachSurface(surfaceId)
    }
    if (ownsDocument && documentRevision > 0) {
      host.disposeDocument(documentId)
    }
  }

  return {
    remoteRenderer,
    syncInitialDocument,
    attach,
    restore,
    resize,
    sendFrame,
    setSuspended,
    setTileMemory,
    setPlaceholders,
    setLiveImage,
    release,
    dispose
  }
}
