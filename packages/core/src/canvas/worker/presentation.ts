import type { CanvasKit } from '@open-pencil/canvaskit'
import type { ColorProfile } from '@open-pencil/scene-graph'

import type { SkiaRenderer } from '#core/canvas/renderer/skia'
import { bitmapDimensions } from '#core/canvas/webgl'

import type { WorkerEvent, WorkerFrameAck, WorkerRenderState } from './protocol'
import type {
  WorkerAllocatedSurface,
  WorkerSurfaceAllocator,
  WorkerSurfaceRequest
} from './surface-allocator'

/** Whether `current` surface presentation must be reconfigured for `(documentColorSpace, wideGamutDisplay)`. */
export function needsPresentationRefresh(
  current: ColorProfile | null,
  documentColorSpace: ColorProfile,
  wideGamutDisplay: boolean
): boolean {
  if (current === null) return true
  return (documentColorSpace === 'display-p3' && wideGamutDisplay) !== (current === 'display-p3')
}

/**
 * Resizes an existing worker surface while reusing its GPU context when possible, falling back to
 * full surface recreation if `resize` is unavailable, returns `null`, or throws.
 */
export function reallocateWorkerSurface(
  ck: CanvasKit,
  allocator: WorkerSurfaceAllocator,
  previous: WorkerAllocatedSurface,
  request: WorkerSurfaceRequest
): WorkerAllocatedSurface | null {
  if (allocator.resize) {
    try {
      const reused = allocator.resize(ck, previous, request)
      if (reused) return reused
      // oxlint-disable-next-line @open-pencil/runtime/no-silent-catch -- Fall back to full surface recreation when in-place context reuse throws.
    } catch {}
  }
  return allocator.create(ck, request)
}

/** Minimal surface record shape operated on by {@link resizeWorkerSurface}. */
export interface ResizableWorkerSurface {
  readonly surfaceId: string
  canvas: OffscreenCanvas | null
  allocated: WorkerAllocatedSurface | null
  renderer: SkiaRenderer | null
  latestRender: { documentRevision: number; frameSequence: number; state: WorkerRenderState } | null
  lastAck: WorkerFrameAck | null
  width: number
  height: number
  dpr: number
  documentColorSpace: ColorProfile
  wideGamutDisplay: boolean
  liveImages?: { reset(): void }
  dirty: boolean
  disposed: boolean
}

/** Target dimensions and optional presentation inputs applied when resizing a worker surface. */
export interface SurfaceDimensionParams {
  width: number
  height: number
  dpr: number
  documentColorSpace?: ColorProfile
  wideGamutDisplay?: boolean
}

/** Updates stored viewport size, DPR, presentation inputs, and any cached `latestRender` snapshot. */
export function applySurfaceDimensions(
  record: Pick<
    ResizableWorkerSurface,
    'width' | 'height' | 'dpr' | 'documentColorSpace' | 'wideGamutDisplay' | 'latestRender'
  >,
  params: SurfaceDimensionParams
): void {
  if (params.documentColorSpace) record.documentColorSpace = params.documentColorSpace
  if (params.wideGamutDisplay !== undefined) record.wideGamutDisplay = params.wideGamutDisplay
  record.width = params.width
  record.height = params.height
  record.dpr = params.dpr
  if (record.latestRender) {
    record.latestRender = {
      ...record.latestRender,
      state: {
        ...record.latestRender.state,
        viewportWidth: params.width,
        viewportHeight: params.height,
        dpr: params.dpr
      }
    }
  }
}

/**
 * Resizes a mounted worker surface to rounded `width * dpr` × `height * dpr`, reusing its GPU
 * context when possible, updating presentation state, and emitting `surface-presentation` or error
 * events. Returns `true` when the surface should schedule a redraw.
 */
export function resizeWorkerSurface(
  ck: CanvasKit | null,
  allocator: WorkerSurfaceAllocator,
  record: ResizableWorkerSurface,
  params: SurfaceDimensionParams,
  post: (event: WorkerEvent) => void
): boolean {
  if (!ck || record.disposed || !record.renderer || !record.allocated) return false
  const prevColorSpace = record.documentColorSpace
  const prevWideGamut = record.wideGamutDisplay
  applySurfaceDimensions(record, params)

  const bitmap = bitmapDimensions(params.width, params.height, params.dpr)
  const previous = record.allocated
  const next = reallocateWorkerSurface(ck, allocator, previous, {
    canvas: record.canvas,
    width: bitmap.width,
    height: bitmap.height,
    documentColorSpace: record.documentColorSpace,
    wideGamutDisplay: record.wideGamutDisplay
  })
  if (!next) {
    post({ type: 'surface-presentation', surfaceId: record.surfaceId, presentation: null })
    post({
      type: 'worker-error',
      surfaceId: record.surfaceId,
      error: 'Failed to resize WebGL2 surface in the render worker'
    })
    return false
  }

  const previousPresentation = record.renderer.presentationColorSpace
  try {
    record.renderer.presentationColorSpace = next.presentation
    record.renderer.replaceSurface(next.surface, { sameContext: next.sameContext })
  } catch (error) {
    record.renderer.presentationColorSpace = previousPresentation
    next.surface.dispose()
    if (!next.sameContext) next.releaseContext()
    throw error
  }
  if (!next.sameContext) {
    record.liveImages?.reset()
    previous.releaseContext()
  }
  record.allocated = next
  record.lastAck = null
  const inputsChanged =
    record.documentColorSpace !== prevColorSpace || record.wideGamutDisplay !== prevWideGamut
  if (next.presentation !== previous.presentation || inputsChanged) {
    post({
      type: 'surface-presentation',
      surfaceId: record.surfaceId,
      presentation: next.presentation
    })
  }
  record.dirty = true
  return true
}

/** Reconfigures `record`'s surface presentation when a replaced document changes color space. */
export function syncSurfaceDocumentColorSpace(
  ck: CanvasKit | null,
  allocator: WorkerSurfaceAllocator,
  record: ResizableWorkerSurface,
  documentColorSpace: ColorProfile,
  post: (event: WorkerEvent) => void
): void {
  if (record.documentColorSpace === documentColorSpace) return
  if (
    needsPresentationRefresh(
      record.allocated?.presentation ?? null,
      documentColorSpace,
      record.wideGamutDisplay
    )
  ) {
    resizeWorkerSurface(
      ck,
      allocator,
      record,
      { width: record.width, height: record.height, dpr: record.dpr, documentColorSpace },
      post
    )
    return
  }
  record.documentColorSpace = documentColorSpace
}

/**
 * Suppresses redundant `frame-ack` messages during steady autonomous background settlement stages
 * (quiet wait, overscan ring, whole-page copy, pyramid, coarse backdrop) so the main thread stays
 * idle until background work completes or visible state changes.
 */
export function shouldEmitFrameAck(
  previous: WorkerFrameAck | null,
  next: WorkerFrameAck,
  wasDirty: boolean
): boolean {
  if (wasDirty || !previous) return true
  if (next.telemetry?.traces.some((event) => event.name === 'tiles:coverage-complete')) return true
  if (
    previous.documentRevision !== next.documentRevision ||
    previous.frameSequence !== next.frameSequence ||
    previous.pageId !== next.pageId ||
    previous.navigationGeneration !== next.navigationGeneration ||
    previous.drawnView.panX !== next.drawnView.panX ||
    previous.drawnView.panY !== next.drawnView.panY ||
    previous.drawnView.zoom !== next.drawnView.zoom
  ) {
    return true
  }
  if (
    !previous.tiledSceneCovered ||
    !next.tiledSceneCovered ||
    previous.tiledScenePending ||
    next.tiledScenePending ||
    previous.hasPendingWork ||
    next.hasPendingWork ||
    previous.visibleTileProgress !== next.visibleTileProgress
  ) {
    return true
  }
  return !(previous.tiledSceneBackgroundPending && next.tiledSceneBackgroundPending)
}
