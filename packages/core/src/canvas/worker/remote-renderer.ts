import type { TransientCanvasPreview } from '#core/canvas/renderer/transient-previews'
import type {
  RemoteCanvasRenderer,
  RemoteRendererProfiler,
  RemoteTiledScene,
  TransientPreviewStore
} from '#core/editor/renderers'
import type { RemoteSceneMetrics } from '#core/profiler'

import type { WorkerFrameAck } from './protocol'
import { toRemoteSceneMetrics } from './telemetry'

/** Tiled scene proxy exposed by a worker-backed remote scene renderer. */
export interface WorkerRemoteTiledScene extends RemoteTiledScene {
  readonly visibleTileProgress: number
}

/** Frame dispatch metadata recorded when sending a render command to the worker. */
export interface SentWorkerFrame {
  documentRevision: number
  frameSequence: number
  navigationGeneration: number
  pageId: string
}

/** Options for {@link createRemoteSceneRenderer}. */
export interface RemoteSceneRendererOptions {
  surfaceId: string
  tracksSceneSettlement?: boolean
  connectorLabelPlaceholder?: string | null
  onProfilerVisibilityChange?: (visible: boolean) => void
  onForgetImage?: (hash: string) => void
  onRedrawNode?: (nodeId: string) => void
  onTransientPreviewSet?: (id: string, preview: TransientCanvasPreview) => void
  onTransientPreviewDelete?: (id: string) => void
  onTransientPreviewClear?: () => void
}

/** Profiler proxy exposed by a worker-backed remote scene renderer. */
export interface WorkerRemoteProfiler extends RemoteRendererProfiler {
  readonly latestMetrics: RemoteSceneMetrics | null
}

/**
 * Host-side `RemoteCanvasRenderer` registered via `editor.addRemoteCanvasRenderer`. Tracks sent
 * versus acknowledged revisions, navigation generations, and frame sequences so `waitForSettlement`
 * cannot resolve on stale pre-edit or pre-navigation coverage.
 */
export interface RemoteSceneRendererHandle extends RemoteCanvasRenderer {
  readonly surfaceId: string
  readonly tiledScene: WorkerRemoteTiledScene
  readonly profiler: WorkerRemoteProfiler
  readonly latestSentRevision: number
  readonly latestSentNavigationGeneration: number
  readonly latestSentFrameSequence: number
  readonly ackedRevision: number
  readonly ackedNavigationGeneration: number
  readonly ackedFrameSequence: number
  connectorLabelPlaceholder: string | null
  /** Marks the renderer pending synchronously when a local graph change occurs before send. */
  markPending(): void
  /** Records that a snapshot or delta for `revision` has been posted to the worker. */
  markRevisionSent(revision: number): void
  /** Records that a render command has been posted to the worker. */
  markFrameSent(frame: SentWorkerFrame): void
  /**
   * Applies a validated frame acknowledgement from the worker. Returns `false` and ignores the
   * payload when the ack belongs to another surface, a superseded page or document revision, or an
   * out-of-order navigation generation / frame sequence.
   */
  applyFrameAck(ack: WorkerFrameAck): boolean
  /** Clears acknowledged and pending state when the worker surface is released. */
  reset(): void
}

/** Creates a {@link RemoteSceneRendererHandle} for a worker-backed scene surface. */
export function createRemoteSceneRenderer(
  options: RemoteSceneRendererOptions
): RemoteSceneRendererHandle {
  const {
    surfaceId,
    onProfilerVisibilityChange,
    onForgetImage,
    onRedrawNode,
    onTransientPreviewSet,
    onTransientPreviewDelete,
    onTransientPreviewClear
  } = options
  const tracksSceneSettlement = options.tracksSceneSettlement ?? true
  const previewEntries = new Map<string, TransientCanvasPreview>()
  const transientPreviews: TransientPreviewStore = {
    get size() {
      return previewEntries.size
    },
    get: (id) => previewEntries.get(id),
    has: (id) => previewEntries.has(id),
    set(id, preview) {
      previewEntries.set(id, preview)
      onTransientPreviewSet?.(id, preview)
      return previewEntries
    },
    delete(id) {
      if (!previewEntries.delete(id)) return false
      onTransientPreviewDelete?.(id)
      return true
    },
    clear() {
      if (previewEntries.size === 0) return
      previewEntries.clear()
      onTransientPreviewClear?.()
    },
    [Symbol.iterator]: () => previewEntries[Symbol.iterator]()
  }

  let latestSentRevision = 0
  let latestSentNavigationGeneration = 0
  let latestSentFrameSequence = 0
  let latestSentPageId: string | null = null

  let ackedRevision = 0
  let ackedNavigationGeneration = 0
  let ackedFrameSequence = 0
  let ackedPageId: string | null = null

  let rawCovered = false
  let rawPending = false
  let rawBackgroundPending = false
  let rawHasPendingWork = false
  let visibleTileProgress = 0
  let localDirty = false
  let hudVisible = false
  let latestMetrics: RemoteSceneMetrics | null = null
  let connectorLabelPlaceholder: string | null = options.connectorLabelPlaceholder ?? null

  function isInFlight(): boolean {
    return (
      localDirty ||
      latestSentRevision > ackedRevision ||
      latestSentNavigationGeneration > ackedNavigationGeneration ||
      latestSentFrameSequence > ackedFrameSequence ||
      (latestSentPageId !== null && ackedPageId !== latestSentPageId)
    )
  }

  function markPending(): void {
    localDirty = true
  }

  function markRevisionSent(revision: number): void {
    if (revision > latestSentRevision) latestSentRevision = revision
    localDirty = false
  }

  function markFrameSent(frame: SentWorkerFrame): void {
    if (frame.documentRevision > latestSentRevision) latestSentRevision = frame.documentRevision
    if (frame.navigationGeneration > latestSentNavigationGeneration) {
      latestSentNavigationGeneration = frame.navigationGeneration
    }
    if (frame.frameSequence > latestSentFrameSequence) latestSentFrameSequence = frame.frameSequence
    latestSentPageId = frame.pageId
    localDirty = false
  }

  function isRegressiveAck(ack: WorkerFrameAck): boolean {
    if (ack.documentRevision < ackedRevision) return true
    if (ack.documentRevision > ackedRevision) return false
    if (ack.navigationGeneration < ackedNavigationGeneration) return true
    if (ack.navigationGeneration > ackedNavigationGeneration) return false
    return ack.frameSequence < ackedFrameSequence
  }

  function applyFrameAck(ack: WorkerFrameAck): boolean {
    if (ack.surfaceId !== surfaceId) return false
    if (latestSentPageId !== null && ack.pageId !== latestSentPageId) return false
    if (ack.documentRevision < latestSentRevision) return false
    if (isRegressiveAck(ack)) return false

    ackedRevision = ack.documentRevision
    ackedNavigationGeneration = ack.navigationGeneration
    ackedFrameSequence = ack.frameSequence
    ackedPageId = ack.pageId
    rawCovered = ack.tiledSceneCovered
    rawPending = ack.tiledScenePending
    rawBackgroundPending = ack.tiledSceneBackgroundPending
    rawHasPendingWork = ack.hasPendingWork
    visibleTileProgress = ack.visibleTileProgress
    if (ack.telemetry) latestMetrics = toRemoteSceneMetrics(ack.telemetry)
    return true
  }

  function reset(): void {
    rawCovered = false
    rawPending = false
    rawBackgroundPending = false
    rawHasPendingWork = false
    visibleTileProgress = 0
    localDirty = false
    ackedPageId = null
    latestMetrics = null
  }

  const tiledScene: WorkerRemoteTiledScene = {
    get visibleTileProgress() {
      return visibleTileProgress
    },
    invalidateNode() {
      markPending()
    },
    invalidateStructure() {
      markPending()
    },
    hasPendingWork() {
      return isInFlight() || rawPending || rawHasPendingWork
    }
  }

  const profiler: WorkerRemoteProfiler = {
    get hudVisible() {
      return hudVisible
    },
    get latestMetrics() {
      return latestMetrics
    },
    setVisible(visible: boolean) {
      if (hudVisible === visible) return
      hudVisible = visible
      onProfilerVisibilityChange?.(visible)
    }
  }

  return {
    surfaceId,
    tracksSceneSettlement,
    transientPreviews,
    tiledScene,
    profiler,
    get pageId() {
      return latestSentPageId ?? ackedPageId
    },
    get tiledSceneCovered() {
      return !isInFlight() && rawCovered
    },
    get tiledScenePending() {
      return isInFlight() || rawPending
    },
    get tiledSceneBackgroundPending() {
      return rawBackgroundPending
    },
    get latestSentRevision() {
      return latestSentRevision
    },
    get latestSentNavigationGeneration() {
      return latestSentNavigationGeneration
    },
    get latestSentFrameSequence() {
      return latestSentFrameSequence
    },
    get ackedRevision() {
      return ackedRevision
    },
    get ackedNavigationGeneration() {
      return ackedNavigationGeneration
    },
    get ackedFrameSequence() {
      return ackedFrameSequence
    },
    get connectorLabelPlaceholder() {
      return connectorLabelPlaceholder
    },
    set connectorLabelPlaceholder(value: string | null) {
      connectorLabelPlaceholder = value
    },
    invalidateVectorPath() {
      markPending()
    },
    invalidateNodePicture() {
      markPending()
    },
    forgetNode() {
      markPending()
    },
    redrawPatternTargetsAround() {
      markPending()
    },
    redrawNode(nodeId: string) {
      markPending()
      onRedrawNode?.(nodeId)
    },
    forgetImage(hash: string) {
      markPending()
      onForgetImage?.(hash)
    },
    markPending,
    markRevisionSent,
    markFrameSent,
    applyFrameAck,
    reset
  }
}
