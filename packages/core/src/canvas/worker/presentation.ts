import type { CanvasKit } from '@open-pencil/canvaskit'
import type { ColorProfile } from '@open-pencil/scene-graph'

import type { SkiaRenderer } from '#core/canvas/renderer/skia'

import type { WorkerEvent, WorkerFrameAck, WorkerRenderState } from './protocol'
import type {
  WorkerAllocatedSurface,
  WorkerSurfaceAllocator,
  WorkerSurfaceRequest
} from './surface-allocator'

/** The drawing-buffer storage API is not in the installed DOM lib yet (Chromium 122+). */
export interface ColorManagedContext {
  drawingBufferColorSpace?: 'srgb' | 'display-p3'
  drawingBufferFormat?: number
  drawingBufferWidth?: number
  drawingBufferHeight?: number
  drawingBufferStorage?: (format: number, width: number, height: number) => void
  RGBA8?: number
  RGBA16F?: number
  getExtension?: (name: string) => { loseContext?: () => void } | null
  getParameter?: (name: number) => unknown
}

/** Input parameters for {@link configurePresentation}. */
export interface PresentationRequest {
  documentColorSpace: ColorProfile
  wideGamutDisplay: boolean
  width: number
  height: number
}

/** Software rasterizers advertise the float extensions but cannot render offscreen float targets. */
const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|software|basic render/i

/** Whether a WebGL unmasked renderer string identifies a hardware GPU rather than software emulation. */
export function isHardwareRenderer(renderer: string | null | undefined): boolean {
  if (typeof renderer !== 'string' || renderer.length === 0) return false
  return !SOFTWARE_RENDERER.test(renderer)
}

/** Whether `context` supports `RGBA16F` drawing-buffer storage with float color-buffer and blend extensions. */
export function hasFloatDrawingBuffer(context: ColorManagedContext): boolean {
  if (typeof context.drawingBufferStorage !== 'function') return false
  if (context.RGBA16F === undefined) return false
  // WebGL methods require their context as `this`, so never call them unbound.
  if (!context.getExtension) return false
  return (
    context.getExtension('EXT_color_buffer_float') != null &&
    context.getExtension('EXT_float_blend') != null
  )
}

/** Read the buffer back instead of trusting a write TS narrowed to the requested value. */
function readColorSpace(context: ColorManagedContext): string {
  return context.drawingBufferColorSpace ?? 'srgb'
}

/** Reinstall the drawing buffer only when its format or size drifted. */
function installDrawingBuffer(
  context: ColorManagedContext,
  format: number,
  request: PresentationRequest
): boolean {
  const matches =
    context.drawingBufferFormat === format &&
    context.drawingBufferWidth === request.width &&
    context.drawingBufferHeight === request.height
  if (matches) return true
  if (typeof context.drawingBufferStorage !== 'function') return false
  try {
    context.drawingBufferStorage(format, request.width, request.height)
  } catch {
    return false
  }
  return context.drawingBufferFormat === format
}

/**
 * CanvasKit 0.41 wraps sRGB on-screen surfaces as RGBA_8888 but every other color
 * space as RGBA_F16 — the pixel format is not configurable (Skia's
 * `modules/canvaskit/canvaskit_bindings.cpp`, `ColorSettings`). A Display-P3 surface
 * therefore only matches the browser buffer when that buffer is floating point, which
 * `drawingBufferStorage` provides on Chromium 122+; WebKit and Firefox have no
 * implementation. Presenting P3 over the default 8-bit buffer produces invalid
 * destination copies and broken blend modes, so it falls back to sRGB.
 *
 * Returns the space actually configured, or null when the buffer cannot be made
 * consistent with the requested surface.
 */
export function configurePresentation(
  context: ColorManagedContext | null,
  request: PresentationRequest
): ColorProfile | null {
  if (!context?.drawingBufferColorSpace) return 'srgb'
  try {
    if (
      request.documentColorSpace === 'display-p3' &&
      request.wideGamutDisplay &&
      hasFloatDrawingBuffer(context) &&
      context.RGBA16F !== undefined &&
      installDrawingBuffer(context, context.RGBA16F, request)
    ) {
      context.drawingBufferColorSpace = 'display-p3'
      if (readColorSpace(context) === 'display-p3') return 'display-p3'
    }
    // 8-bit is already the browser default, so sRGB only has to undo a float buffer we
    // installed earlier. Reallocating the default buffer on every resize would decouple it
    // from the canvas size. Browsers without drawingBufferStorage never need this.
    if (
      context.RGBA8 !== undefined &&
      context.drawingBufferFormat !== undefined &&
      context.drawingBufferFormat !== context.RGBA8 &&
      !installDrawingBuffer(context, context.RGBA8, request)
    ) {
      return null
    }
    if (context.drawingBufferColorSpace !== 'srgb') context.drawingBufferColorSpace = 'srgb'
    return readColorSpace(context) === 'srgb' ? 'srgb' : null
  } catch {
    return null
  }
}

/** Clamps and rounds a CSS viewport size and device pixel ratio to physical bitmap pixels. */
export function bitmapDimensions(
  width: number,
  height: number,
  dpr: number
): { width: number; height: number } {
  return {
    width: Math.max(1, Math.round(width * dpr)),
    height: Math.max(1, Math.round(height * dpr))
  }
}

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

/**
 * Resizes a mounted worker surface to rounded `width * dpr` × `height * dpr`, reusing its GPU
 * context when possible, updating presentation state, and emitting `surface-presentation` or error
 * events. Returns `true` when the surface should schedule a redraw.
 */
export function resizeWorkerSurface(
  ck: CanvasKit | null,
  allocator: WorkerSurfaceAllocator,
  record: ResizableWorkerSurface,
  params: {
    width: number
    height: number
    dpr: number
    documentColorSpace?: ColorProfile
    wideGamutDisplay?: boolean
  },
  post: (event: WorkerEvent) => void
): boolean {
  if (!ck || record.disposed || !record.renderer || !record.allocated) return false
  const prevColorSpace = record.documentColorSpace
  const prevWideGamut = record.wideGamutDisplay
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

  record.renderer.presentationColorSpace = next.presentation
  record.renderer.replaceSurface(next.surface, { sameContext: next.sameContext })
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
