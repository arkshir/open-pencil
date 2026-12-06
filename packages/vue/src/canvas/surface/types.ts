import type { EditorState } from '@open-pencil/core'
import type { SkiaRenderer } from '@open-pencil/core/canvas'
import type { CanvasWorkerFactory } from '@open-pencil/core/canvas/worker'
import type { ViewportTransform } from '@open-pencil/core/geometry'
import type { ColorProfile } from '@open-pencil/scene-graph'
import type { Rect } from '@open-pencil/scene-graph/primitives'

/**
 * Options for {@link useCanvas}.
 */
export type CanvasRenderLayer = 'full' | 'scene' | 'overlays'

/** Whether {@link useCanvas} offloads rendering to a Web Worker `OffscreenCanvas`. */
export type CanvasWorkerMode = 'auto' | 'always' | 'off'

/** Thread currently owning a canvas element's rendering surface (`data-render-thread`). */
export type CanvasRenderThread = 'worker' | 'main'

export interface UseCanvasOptions {
  shouldSuspendRender?: () => boolean
  /**
   * Selects which render layer this canvas owns.
   */
  layer?: CanvasRenderLayer
  /**
   * Controls Web Worker `OffscreenCanvas` rendering.
   *
   * Defaults to `'auto'`, which enables the worker only for `layer === 'scene'` when
   * `preserveDrawingBuffer` is not requested, falling back to the main thread when unsupported or
   * if pre-transfer initialization fails.
   */
  worker?: CanvasWorkerMode
  /**
   * Optional factory overriding the default module Web Worker transport, intended for
   * deterministic loopback and fault-injection tests.
   */
  workerFactory?: CanvasWorkerFactory
  /**
   * Forces ruler visibility on or off for this canvas.
   *
   * When omitted, the composable falls back to viewport and URL-param logic.
   */
  showRulers?: boolean
  /**
   * Screen rectangles of UI floating over this canvas, in canvas CSS pixels, read every frame.
   * Overlays that pin to the viewport edge, such as issue edge pins, keep clear of them.
   */
  getOverlayObstacles?: () => readonly Rect[]
  /**
   * Keeps the drawing buffer after presenting frames.
   *
   * Useful for screenshot or pixel-readback workflows, but may increase memory
   * usage depending on the browser and GPU backend.
   */
  preserveDrawingBuffer?: boolean
  /**
   * Called once the rendering surface is ready.
   */
  onReady?: () => void
  /**
   * Called instead of `onReady` when the surface cannot start, as when CanvasKit fails to
   * load. Without it the failure is left unhandled.
   */
  onFailed?: (error: unknown) => void
  /**
   * Called when a transferred worker `<canvas>` fails post-transfer (for example WebGL2 surface
   * creation failure or a mid-session worker crash) so the host can replace it with a fresh keyed
   * `<canvas>` that falls back to the main-thread renderer. Return `false` (or omit the callback)
   * when the host cannot remount so `onFailed` is invoked instead and loading overlays never hang.
   */
  onWorkerRecovery?: (error: unknown) => unknown
  /**
   * Reports the color space the canvas actually presents, including fallbacks, or null
   * when no surface could be configured.
   */
  onPresentation?: (colorSpace: ColorProfile | null) => void
  /**
   * Supplies the view state rendered by this canvas. Defaults to `editor.state`.
   *
   * Multiple canvas surfaces can use independent view state while sharing one
   * document graph, history, and editor event bus.
   */
  getRenderState?: () => EditorState
  /**
   * Returns the matching pane's local overlay renderer so worker scene profiler HUD metrics update
   * only that pane rather than overwriting every split pane.
   */
  getOverlayRenderer?: () => SkiaRenderer | null
  /**
   * Called after each frame this canvas draws, with the pan and zoom it was drawn at. DOM laid
   * over the canvas, such as preview islands, follows these to stay in step with the drawing
   * instead of running ahead of it while the canvas is still catching up.
   */
  onFrame?: (view: ViewportTransform) => void
  /**
   * Receives this canvas surface's CSS viewport size after creation and resize.
   */
  onViewportResize?: (width: number, height: number) => void
  /**
   * Receives how far this canvas moved in the browser viewport when it was resized, as when a
   * panel beside it hides. Pan the view by as much the other way to keep the drawing still on
   * screen. Not called by default; on a page that scrolls, a move measured here includes scroll.
   */
  onViewportMove?: (dx: number, dy: number) => void
}
