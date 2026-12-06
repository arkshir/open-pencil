import {
  hasFloatDrawingBuffer,
  isHardwareRenderer,
  type ColorManagedContext
} from '@open-pencil/core/canvas/worker'
import { IS_BROWSER } from '@open-pencil/core/constants'

const UNMASKED_RENDERER_WEBGL = 0x9246

let floatBufferSupport: boolean | null = null

function rendererName(context: ColorManagedContext): string | null {
  const info = context.getExtension?.('WEBGL_debug_renderer_info')
  if (!info || !context.getParameter) return null
  const renderer = context.getParameter(UNMASKED_RENDERER_WEBGL)
  return typeof renderer === 'string' ? renderer : null
}

function probeDrawingBufferContext(): ColorManagedContext | null {
  const probe = document.createElement('canvas')
  probe.width = 1
  probe.height = 1
  return probe.getContext('webgl2') ?? probe.getContext('webgl')
}

function probeFloatDrawingBufferSupport(): boolean {
  const context = probeDrawingBufferContext()
  if (!context) return false
  // Software renderers cannot render the offscreen float targets Skia needs once the
  // drawing buffer is float, and a software compositor has no wide-gamut output either.
  const supported = isHardwareRenderer(rendererName(context)) && hasFloatDrawingBuffer(context)
  context.getExtension?.('WEBGL_lose_context')?.loseContext?.()
  return supported
}

/**
 * Whether this browser can present a Display-P3 canvas right now: a P3 display, a hardware
 * renderer, and the floating-point drawing buffer CanvasKit's P3 on-screen surface
 * requires (Chromium 122+; WebKit and Firefox have no drawingBufferStorage).
 *
 * The media query is checked live so moving a window between sRGB and Display-P3 displays
 * reflects the active screen, while the WebGL capability probe stays cached once run.
 */
export function supportsWideGamutPresentation(): boolean {
  if (!IS_BROWSER) return false
  if (!window.matchMedia('(color-gamut: p3)').matches) return false
  floatBufferSupport ??= probeFloatDrawingBufferSupport()
  return floatBufferSupport
}
