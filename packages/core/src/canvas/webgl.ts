import type { CanvasKit } from '@open-pencil/canvaskit'
import type { ColorProfile } from '@open-pencil/scene-graph'

type WebGLCanvas = Parameters<CanvasKit['GetWebGLContext']>[0]
type WebGLContextAttributes = Parameters<CanvasKit['GetWebGLContext']>[1]
type WebGLHandle = ReturnType<CanvasKit['GetWebGLContext']>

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

/** Configuration for {@link createWebGLContextParking}. */
export interface WebGLContextParkingOptions {
  /** Creates a throwaway 1×1 canvas (`HTMLCanvasElement` on main thread, `OffscreenCanvas` in workers). */
  createParkingCanvas: () => WebGLCanvas | null
  /** Optional attributes forwarded to `CanvasKit.GetWebGLContext` for the parking canvas. */
  contextAttributes?: WebGLContextAttributes
}

/** Releases WebGL contexts from CanvasKit while parking the active slot on a 1×1 fallback context. */
export interface WebGLContextParking {
  release(
    ck: CanvasKit,
    handle: WebGLHandle,
    context: WebGL2RenderingContext | WebGLRenderingContext | null
  ): void
}

function tryActivateParking(ck: CanvasKit, parking: WebGLHandle): boolean {
  try {
    const grContext = ck.MakeGrContext(parking)
    if (!grContext) return false
    grContext.delete()
    return true
  } catch {
    return false
  }
}

/**
 * Creates a per-`CanvasKit` 1×1 parking-context releaser.
 *
 * `CanvasKit.deleteContext` removes the handle from Emscripten's table but leaves `ck.ctx` pointing
 * at the last current WebGL context, pinning the deleted canvas alive. Making a tiny 1×1 parking
 * context current releases that reference; if WebKit drops the oldest parking context under tab
 * churn, the stale handle is deleted and replaced transparently.
 */
export function createWebGLContextParking(
  options: WebGLContextParkingOptions
): WebGLContextParking {
  const handles = new WeakMap<CanvasKit, WebGLHandle>()

  function obtainHandle(ck: CanvasKit): WebGLHandle | null {
    const existing = handles.get(ck)
    if (existing !== undefined) return existing
    const canvas = options.createParkingCanvas()
    if (!canvas) return null
    canvas.width = 1
    canvas.height = 1
    const handle = options.contextAttributes
      ? ck.GetWebGLContext(canvas, options.contextAttributes)
      : ck.GetWebGLContext(canvas)
    if (!handle) return null
    handles.set(ck, handle)
    return handle
  }

  function dropHandle(ck: CanvasKit, parking: WebGLHandle): void {
    handles.delete(ck)
    try {
      ck.deleteContext(parking)
      // oxlint-disable-next-line @open-pencil/runtime/no-silent-catch -- Evicted parking handle may already be gone.
    } catch {}
  }

  function park(ck: CanvasKit): void {
    const parking = obtainHandle(ck)
    if (!parking || tryActivateParking(ck, parking)) return
    dropHandle(ck, parking)
    const replacement = obtainHandle(ck)
    if (replacement && !tryActivateParking(ck, replacement)) {
      dropHandle(ck, replacement)
    }
  }

  return {
    release(ck, handle, context) {
      const wasCurrent = context !== null && Reflect.get(ck, 'ctx') === context
      ck.deleteContext(handle)
      if (wasCurrent) park(ck)
    }
  }
}
