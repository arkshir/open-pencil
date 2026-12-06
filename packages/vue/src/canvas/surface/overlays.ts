import { stagedSlide, type Editor, type EditorState } from '@open-pencil/core'
import {
  hitTestIssueMarkers,
  hitTestStatusLabels,
  type SkiaRenderer
} from '@open-pencil/core/canvas'
import type { ViewportTransform } from '@open-pencil/core/geometry'

import { useViewportKind } from '#vue/editor/viewport-kind/use'

/** Options controlling when {@link resolveOverlayRenderState} locks overlays to `drawn`. */
export interface OverlayRenderStateOptions {
  /** Active pointer drag kind; anything other than `'pan'` keeps live main-thread coordinates. */
  dragType?: string | null
  /** Whether an interactive edit lease (`editor.isInteractiveEditing()`) is active. */
  interactive?: boolean
}

/** Whether two viewport transforms have identical `panX`, `panY`, and `zoom`. */
export function isSameViewportTransform(
  a: ViewportTransform | null | undefined,
  b: ViewportTransform | null | undefined
): boolean {
  return Boolean(a && b && a.panX === b.panX && a.panY === b.panY && a.zoom === b.zoom)
}

/**
 * Aligns the `overlays` canvas view transform (`panX`, `panY`, `zoom`) to the scene's last
 * presented `drawn` frame during active pan/zoom navigation so selection borders and labels stay
 * locked to worker-rendered scene tiles, while preserving immediate main-thread feedback for idle
 * frames and local pointer tools, drags, edits, and inline text entry.
 */
export function resolveOverlayRenderState(
  live: EditorState,
  drawn: ViewportTransform | null,
  options?: OverlayRenderStateOptions
): EditorState {
  if (!drawn || live.navigation.phase === 'idle') return live
  const hasNonPanDrag = options?.dragType != null && options.dragType !== 'pan'
  const hasLocalTool =
    hasNonPanDrag ||
    options?.interactive === true ||
    live.marquee !== null ||
    live.penState !== null ||
    live.pencilState !== null ||
    live.editingTextId !== null
  if (hasLocalTool || isSameViewportTransform(drawn, live)) return live
  return { ...live, panX: drawn.panX, panY: drawn.panY, zoom: drawn.zoom }
}

export type RulerVisibilityOptions = {
  showRulers?: boolean
}

export function createRulerVisibility(options?: RulerVisibilityOptions) {
  const { isMobile } = useViewportKind()

  return function shouldShowRulers() {
    if (options?.showRulers === false) return false
    return !isMobile.value
  }
}

export function createCanvasHitTests(editor: Editor, getRenderer: () => SkiaRenderer | null) {
  // A slide on the stage hides every label around it, so none takes a click.
  const onStage = () => stagedSlide(editor.graph, editor.state) !== null

  function hitTestSectionTitle(canvasX: number, canvasY: number) {
    if (onStage()) return null
    return (
      getRenderer()?.hitTestSectionTitle(
        editor.graph,
        canvasX,
        canvasY,
        editor.state.rotationPreview
      ) ?? null
    )
  }

  function hitTestComponentLabel(canvasX: number, canvasY: number) {
    if (onStage()) return null
    return (
      getRenderer()?.hitTestComponentLabel(
        editor.graph,
        canvasX,
        canvasY,
        editor.state.rotationPreview
      ) ?? null
    )
  }

  function hitTestFrameTitle(canvasX: number, canvasY: number) {
    if (onStage()) return null
    return (
      getRenderer()?.hitTestFrameTitle(
        editor.graph,
        canvasX,
        canvasY,
        editor.state.rotationPreview
      ) ?? null
    )
  }

  /** Issue marker under a point in canvas-element CSS pixels, from the last drawn frame. */
  function hitTestIssueMarker(screenX: number, screenY: number) {
    const renderer = getRenderer()
    return renderer ? hitTestIssueMarkers(renderer.issueMarkers, screenX, screenY) : null
  }

  /** Status pill or dot under a point in canvas-element CSS pixels, from the last drawn frame. */
  function hitTestStatusLabel(screenX: number, screenY: number) {
    const renderer = getRenderer()
    return renderer ? hitTestStatusLabels(renderer.statusLabels, screenX, screenY) : null
  }

  return {
    hitTestSectionTitle,
    hitTestComponentLabel,
    hitTestFrameTitle,
    hitTestIssueMarker,
    hitTestStatusLabel
  }
}
