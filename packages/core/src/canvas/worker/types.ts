import type { ColorProfile, SceneGraph } from '@open-pencil/scene-graph'

import type { FontManager } from '#core/text/font/manager'

import type {
  CanvasWorkerFactory,
  WorkerFrameAck,
  WorkerGraphDelta,
  WorkerLiveImageFrame,
  WorkerPlaceholders,
  WorkerRenderState,
  WorkerRuntimeAssets,
  WorkerTileMemory
} from './protocol'

/** Options for {@link createCanvasWorkerHost}. */
export interface CanvasWorkerHostOptions {
  workerFactory?: CanvasWorkerFactory
  assets?: WorkerRuntimeAssets
  fonts?: FontManager
  baseURL?: string
  bootstrapTimeoutMs?: number
  surfaceTimeoutMs?: number
  getTimeOrigin?: () => number
}

/** Outcome of posting a live shader frame to a worker surface. */
export type WorkerLiveImageDelivery = 'sent' | 'skipped' | 'transfer-failed'

/** Error scoped to mounting or restoring a single worker surface (distinct from a worker crash). */
export class WorkerSurfaceError extends Error {
  readonly surfaceId: string
  constructor(surfaceId: string, message: string) {
    super(message)
    this.name = 'WorkerSurfaceError'
    this.surfaceId = surfaceId
  }
}

/** Per-surface event callbacks subscribed on a {@link CanvasWorkerHost}. */
export interface WorkerSurfaceEventHandlers {
  onFrameAck?: (ack: WorkerFrameAck) => void
  onPresentation?: (presentation: ColorProfile | null) => void
  onRestored?: (presentation: ColorProfile) => void
  onLiveImageFallback?: (hash: string) => void
  onError?: (error: Error) => void
}

/** Parameters for restoring a retained surface after `releaseSurface`. `width` and `height` are CSS pixels; the worker sizes the bitmap to `Math.max(1, Math.round(extent * dpr))`. */
export interface WorkerRestoreSurfaceParams {
  surfaceId: string
  width: number
  height: number
  dpr: number
  documentColorSpace: ColorProfile
  wideGamutDisplay: boolean
  placeholders?: WorkerPlaceholders
  memory?: WorkerTileMemory
  signal?: AbortSignal
}

/** Parameters for attaching an `OffscreenCanvas` (or headless `null` target) to the worker. `width` and `height` are CSS pixels. */
export interface WorkerAttachSurfaceParams extends WorkerRestoreSurfaceParams {
  documentId: string
  canvas: OffscreenCanvas | null
}

/** Parameters for resizing an active worker surface. `width` and `height` are CSS pixels. */
export interface WorkerResizeSurfaceParams {
  surfaceId: string
  width: number
  height: number
  dpr: number
  documentColorSpace?: ColorProfile
  wideGamutDisplay?: boolean
}

/** Parameters for posting a frame render state to a worker surface. */
export interface WorkerRenderParams {
  surfaceId: string
  documentRevision: number
  frameSequence: number
  state: WorkerRenderState
  suspended?: boolean
}

/** Parameters for posting a serialized transient `SkPicture` preview to a worker surface. */
export interface WorkerSetTransientPreviewParams {
  surfaceId: string
  id: string
  pageId: string
  bytes: Uint8Array
  replaceId?: string
  insertIndex?: number
}

/** Parameters for forwarding or clearing a live shader image frame on a worker surface. */
export interface WorkerSetLiveImageParams {
  surfaceId: string
  hash: string
  nodeIds: readonly string[]
  frame: WorkerLiveImageFrame | null
}

/** Host-side client wrapping one canvas render worker endpoint. */
export interface CanvasWorkerHost {
  bootstrap(signal?: AbortSignal): Promise<{ workerTimeOrigin: number }>
  getTimeOriginOffsetMs(): number | undefined
  syncDocument(documentId: string, graph: SceneGraph, documentRevision: number): void
  applyDocumentDelta(
    documentId: string,
    documentRevision: number,
    delta: WorkerGraphDelta,
    transfer?: Transferable[]
  ): void
  updateBlockedNodes(
    documentId: string,
    documentRevision: number,
    block: readonly string[],
    unblock: readonly string[]
  ): void
  disposeDocument(documentId: string): void
  attachSurface(params: WorkerAttachSurfaceParams): Promise<{ presentation: ColorProfile }>
  restoreSurface(params: WorkerRestoreSurfaceParams): Promise<{ presentation: ColorProfile }>
  resizeSurface(params: WorkerResizeSurfaceParams): void
  releaseSurface(surfaceId: string): void
  detachSurface(surfaceId: string): void
  render(params: WorkerRenderParams): void
  setSuspended(surfaceId: string, suspended: boolean): void
  setTileMemory(surfaceId: string, memory: WorkerTileMemory): void
  setPlaceholders(surfaceId: string, placeholders: WorkerPlaceholders): void
  setProfilerVisible(surfaceId: string, visible: boolean): void
  setTransientPreview(params: WorkerSetTransientPreviewParams): void
  deleteTransientPreview(surfaceId: string, id: string): void
  clearTransientPreviews(surfaceId: string): void
  setLiveImage(params: WorkerSetLiveImageParams): WorkerLiveImageDelivery
  onSurfaceEvent(surfaceId: string, handlers: WorkerSurfaceEventHandlers): () => void
  onWorkerError(listener: (error: Error) => void): () => void
  dispose(): void
}
