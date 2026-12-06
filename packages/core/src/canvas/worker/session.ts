import type { ColorProfile, SceneGraph } from '@open-pencil/scene-graph'

import type { TransientCanvasPreview } from '#core/canvas/renderer/transient-previews'
import type { Editor } from '#core/editor'
import type { EditorState } from '#core/editor/types'
import { fontManager, type FontManager } from '#core/text/font/manager'

import type {
  CanvasWorkerHost,
  WorkerAttachSurfaceParams,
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

/** Shared document mirror coordinator used when split panes view the same `Editor`. */
export interface WorkerDocumentSync {
  readonly revision: number
  isOutOfSync(): boolean
  ensureSynced(): number
  subscribe(onRevisionSent: (revision: number) => void): () => void
}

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
  shouldShowRulers: () => boolean
  tracksSceneSettlement?: boolean
  connectorLabelPlaceholder?: string | null
  /** Calls `editor.ensureLocalRenderer()` after attach when no local renderer is present. */
  ensureLocalRenderer?: boolean
  /** Disposes `documentId` in the worker on teardown (set `false` for shared ref-counted mirrors). */
  ownsDocument?: boolean
  onFrameAck?: (ack: WorkerFrameAck, renderer: RemoteSceneRendererHandle) => void
  onPresentation?: (presentation: ColorProfile | null) => void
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
  ): boolean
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
  const { host, editor, documentId, surfaceId, shouldShowRulers } = options
  const documentSync = options.documentSync
  const fonts = options.fonts ?? fontManager
  const ownsDocument = options.ownsDocument ?? !documentSync

  let documentRevision = 0
  let frameSequence = 0
  let lastSyncedGraph: SceneGraph | null = null
  let lastSyncedSceneVersion = -1
  let lastSyncedPreviewVersion = -1
  let hasSurface = false
  let attached = false
  let released = false
  let disposed = false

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

  const remoteRenderer = createRemoteSceneRenderer({
    surfaceId,
    tracksSceneSettlement: options.tracksSceneSettlement ?? true,
    connectorLabelPlaceholder: options.connectorLabelPlaceholder ?? null,
    onProfilerVisibilityChange: (visible) => {
      if (attached && !disposed) host.setProfilerVisible(surfaceId, visible)
    },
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
    if (documentSync) {
      documentRevision = documentSync.ensureSynced()
      remoteRenderer.markRevisionSent(documentRevision)
      return
    }
    documentRevision++
    lastSyncedGraph = editor.graph
    lastSyncedSceneVersion = editor.state.sceneVersion
    lastSyncedPreviewVersion = editor.graph.positionPreviewVersion
    remoteRenderer.markRevisionSent(documentRevision)
    host.syncDocument(documentId, editor.graph, documentRevision)
  }

  function isGraphOutOfSync(): boolean {
    if (documentSync) return documentSync.isOutOfSync()
    return (
      editor.graph !== lastSyncedGraph ||
      editor.state.sceneVersion !== lastSyncedSceneVersion ||
      editor.graph.positionPreviewVersion !== lastSyncedPreviewVersion
    )
  }

  function pruneStaleTransientPreviews(): void {
    if (!attached || released) return
    for (const [id, preview] of remoteRenderer.transientPreviews) {
      if (preview.graph !== editor.graph) host.deleteTransientPreview(surfaceId, id)
    }
  }

  const stopDocumentSync = documentSync?.subscribe((revision) => {
    if (disposed) return
    documentRevision = revision
    remoteRenderer.markRevisionSent(revision)
  })

  const stopGraphReplaced = editor.onEditorEvent('graph:replaced', () => {
    if (disposed || (!hasSurface && documentRevision === 0)) return
    pruneStaleTransientPreviews()
    if (!documentSync) syncSnapshotNow()
  })

  const stopRenderRequested = editor.onEditorEvent('render:requested', () => {
    if (disposed || !attached || released) return
    if (isGraphOutOfSync()) remoteRenderer.markPending()
  })

  function forwardBlockedNodes(
    graph: SceneGraph,
    block: readonly string[],
    unblock: readonly string[]
  ): void {
    if (disposed || graph !== editor.graph || documentRevision === 0) return
    documentRevision++
    remoteRenderer.markRevisionSent(documentRevision)
    host.updateBlockedNodes(documentId, documentRevision, block, unblock)
  }

  const stopNodesBlocked = documentSync
    ? null
    : fonts.onNodesBlocked((graph, nodeIds) => {
        forwardBlockedNodes(graph, nodeIds, [])
      })

  const stopNodesUnblocked = documentSync
    ? null
    : fonts.onNodesUnblocked((graph, nodeIds) => {
        forwardBlockedNodes(graph, [], nodeIds)
      })

  const stopSurfaceEvents = host.onSurfaceEvent(surfaceId, {
    onFrameAck(ack) {
      if (disposed || !attached || released) return
      if (!remoteRenderer.applyFrameAck(ack)) return
      options.onFrameAck?.(ack, remoteRenderer)
    },
    onPresentation(presentation) {
      if (disposed) return
      options.onPresentation?.(presentation)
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
    if (isGraphOutOfSync()) syncSnapshotNow()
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
    if (isGraphOutOfSync()) syncSnapshotNow()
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
  ): boolean {
    if (disposed || !attached || released) {
      closeWorkerLiveImageFrame(frame)
      return false
    }
    return host.setLiveImage({ surfaceId, hash, nodeIds: [...nodeIds], frame })
  }

  function release(): void {
    if (disposed || !hasSurface || released) return
    released = true
    attached = false
    editor.removeRemoteCanvasRenderer(remoteRenderer)
    remoteRenderer.reset()
    host.releaseSurface(surfaceId)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    stopDocumentSync?.()
    stopGraphReplaced()
    stopRenderRequested()
    stopNodesBlocked?.()
    stopNodesUnblocked?.()
    stopSurfaceEvents()
    if (attached) {
      attached = false
      editor.removeRemoteCanvasRenderer(remoteRenderer)
    }
    remoteRenderer.reset()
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
