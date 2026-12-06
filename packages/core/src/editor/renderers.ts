import type { CanvasKit } from '@open-pencil/canvaskit'
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'

import { createOffscreenRenderer } from '#core/canvas/renderer/offscreen'
import type { SkiaRenderer } from '#core/canvas/renderer/skia'
import type { TransientCanvasPreview } from '#core/canvas/renderer/transient-previews'
import { getCanvasKit } from '#core/canvaskit'
import { installTextBaselineMeasurer, installTextMeasurer, type TextMeasurer } from '#core/layout'
import type { RemoteSceneMetrics } from '#core/profiler'
import { TextEditor } from '#core/text/editor'
import { installTextInkMeasurer } from '#core/text/ink'

import type { GraphEventRenderer } from './graph-events'

/** Tiled scene status and invalidation surface exposed by a remote scene-renderer handle. */
export interface RemoteTiledScene {
  invalidateNode(nodeId: string, graph?: SceneGraph): void
  invalidateStructure(nodeId?: string, parentId?: string | null): void
  hasPendingWork(): boolean
}

/** Profiler visibility controls and latest metrics exposed by a remote scene-renderer handle. */
export interface RemoteRendererProfiler {
  readonly hudVisible: boolean
  readonly latestMetrics?: RemoteSceneMetrics | null
  setVisible(visible: boolean): void
}

/** Transient preview store exposed by local and remote canvas renderers. */
export type TransientPreviewStore = Pick<
  Map<string, TransientCanvasPreview>,
  'get' | 'has' | 'set' | 'delete' | 'clear' | 'size' | typeof Symbol.iterator
>

/**
 * A non-local scene renderer (such as a Web Worker `OffscreenCanvas` surface) registered on an
 * editor. It participates in settlement checks, graph-event invalidation, profiler visibility,
 * and transient previews without replacing `editor.renderer`.
 */
export interface RemoteCanvasRenderer extends GraphEventRenderer {
  readonly ck?: never
  readonly tracksSceneSettlement: boolean
  readonly pageId: string | null
  readonly tiledSceneCovered: boolean
  readonly tiledScenePending: boolean
  readonly tiledSceneBackgroundPending?: boolean
  readonly tiledScene: RemoteTiledScene
  readonly profiler: RemoteRendererProfiler
  readonly transientPreviews: TransientPreviewStore
  readonly connectorLabelPlaceholder?: string | null
  redrawNode(nodeId: string, graph?: SceneGraph): void
  forgetImage(hash: string): void
}

/** Any canvas renderer attached to an editor: a local `SkiaRenderer` or a remote handle. */
export type CanvasRenderer = SkiaRenderer | RemoteCanvasRenderer

/** Whether `renderer` is a local main-thread `SkiaRenderer` with synchronous CanvasKit access. */
export function isLocalCanvasRenderer(renderer: CanvasRenderer): renderer is SkiaRenderer {
  return 'ck' in renderer && renderer.ck !== undefined
}

/** Measures `node` with `renderer`, the editor's current one, for layout. */
type RendererTextMeasurer = (
  renderer: SkiaRenderer,
  node: SceneNode,
  maxWidth?: number
) => ReturnType<TextMeasurer>

/**
 * The canvases drawing an editor's document: the CanvasKit they share, each canvas's renderer
 * (local or remote), the synchronous local one the editor measures with, and the text editor
 * built on CanvasKit. While a local renderer is attached — either explicitly via `setCanvasKit`
 * or lazily via `ensureLocalRenderer` when only remote renderers are present — layout measures
 * text, text ink, and baselines with the current one. `onFirstCanvas` runs when the editor gains
 * its first local measurer, as a page shown before then needs laying out.
 */
export function createCanvasRenderers(
  measureText: RendererTextMeasurer,
  onFirstCanvas: () => void = () => undefined
) {
  let ck: CanvasKit | null = null
  let current: SkiaRenderer | null = null
  let fallback: SkiaRenderer | null = null
  let pendingFallback: Promise<SkiaRenderer | null> | null = null
  let fallbackEpoch = 0
  let disposed = false
  const localRenderers = new Set<SkiaRenderer>()
  const remoteRenderers = new Set<RemoteCanvasRenderer>()
  const renderers = new Set<CanvasRenderer>()
  let textEditor: TextEditor | null = null
  let uninstallTextMeasurer: (() => void) | null = null
  let uninstallTextInkMeasurer: (() => void) | null = null
  let uninstallTextBaselineMeasurer: (() => void) | null = null

  function invalidatePendingFallback() {
    fallbackEpoch++
    pendingFallback = null
  }

  function releaseFallback() {
    if (!fallback) return
    const owned = fallback
    fallback = null
    if (current === owned) {
      current = localRenderers.values().next().value ?? null
    }
    if (!owned.isDestroyed()) owned.destroy()
  }

  function installLocalRenderer(canvasKit: CanvasKit, renderer: SkiaRenderer) {
    ck = canvasKit
    current = renderer
    textEditor ??= new TextEditor(canvasKit)
    uninstallTextMeasurer?.()
    // Measures with the editor's current local renderer, which removing this one falls back from.
    uninstallTextMeasurer =
      typeof renderer.measureTextNode === 'function'
        ? installTextMeasurer((node, maxWidth) =>
            current ? measureText(current, node, maxWidth) : null
          )
        : null
    uninstallTextInkMeasurer?.()
    uninstallTextInkMeasurer =
      typeof renderer.measureTextInk === 'function'
        ? installTextInkMeasurer((node) => current?.measureTextInk(node))
        : null
    uninstallTextBaselineMeasurer?.()
    uninstallTextBaselineMeasurer =
      typeof renderer.measureTextBaseline === 'function'
        ? installTextBaselineMeasurer((node) => current?.measureTextBaseline(node))
        : null
  }

  function setCanvasKit(canvasKit: CanvasKit, renderer: SkiaRenderer) {
    invalidatePendingFallback()
    const first = current === null
    releaseFallback()
    localRenderers.add(renderer)
    renderers.add(renderer)
    installLocalRenderer(canvasKit, renderer)
    if (first) onFirstCanvas()
  }

  function releaseTextMeasurer() {
    uninstallTextMeasurer?.()
    uninstallTextMeasurer = null
    uninstallTextInkMeasurer?.()
    uninstallTextInkMeasurer = null
    uninstallTextBaselineMeasurer?.()
    uninstallTextBaselineMeasurer = null
  }

  function removeCanvasRenderer(renderer: SkiaRenderer) {
    if (renderer === fallback) {
      releaseFallback()
      if (current === null) releaseTextMeasurer()
      return
    }
    localRenderers.delete(renderer)
    renderers.delete(renderer)
    if (current === renderer) {
      current = localRenderers.values().next().value ?? fallback
    }
    if (current === null) releaseTextMeasurer()
  }

  function addRemoteCanvasRenderer(renderer: RemoteCanvasRenderer) {
    remoteRenderers.add(renderer)
    renderers.add(renderer)
  }

  function removeRemoteCanvasRenderer(renderer: RemoteCanvasRenderer) {
    if (!remoteRenderers.delete(renderer)) return
    renderers.delete(renderer)
    if (remoteRenderers.size === 0 && localRenderers.size === 0) {
      invalidatePendingFallback()
      if (fallback) {
        releaseFallback()
        releaseTextMeasurer()
      }
    }
  }

  const getRenderer = () => current

  function isFallbackSuperseded(epoch: number): boolean {
    return disposed || epoch !== fallbackEpoch || current !== null
  }

  /**
   * Ensures a synchronous local `SkiaRenderer` is available as `editor.renderer`, creating a
   * minimal 1×1 offscreen renderer when no local canvas renderer is attached (for example, when
   * only a remote scene-renderer handle is active). Replaced and destroyed once a real local
   * renderer attaches, the last remote renderer detaches, or the editor disposes.
   */
  function ensureLocalRenderer(canvasKit?: CanvasKit): Promise<SkiaRenderer | null> {
    if (disposed) return Promise.resolve(null)
    if (current) return Promise.resolve(current)
    if (pendingFallback) return pendingFallback
    const epoch = fallbackEpoch
    const loading = (async () => {
      const resolvedCk = canvasKit ?? ck ?? (await getCanvasKit())
      if (isFallbackSuperseded(epoch)) return getRenderer()
      const created = await createOffscreenRenderer(resolvedCk)
      if (!created) return null
      if (isFallbackSuperseded(epoch)) {
        created.destroy()
        return getRenderer()
      }
      created.tracksSceneSettlement = false
      fallback = created
      installLocalRenderer(resolvedCk, created)
      onFirstCanvas()
      return created
    })().finally(() => {
      if (pendingFallback === loading) pendingFallback = null
    })
    pendingFallback = loading
    return loading
  }

  /** Every attached canvas renderer plus the internal offscreen fallback when active. */
  function* allRenderers(): Iterable<CanvasRenderer> {
    yield* renderers
    if (fallback) yield fallback
  }

  function dispose() {
    disposed = true
    invalidatePendingFallback()
    releaseFallback()
    releaseTextMeasurer()
  }

  return {
    /** Every explicitly attached renderer (local and remote), live: the set itself, not a copy. */
    renderers,
    allRenderers,
    getCk: () => ck,
    getRenderer,
    getTextEditor: () => textEditor,
    actions: {
      setCanvasKit,
      removeCanvasRenderer,
      addRemoteCanvasRenderer,
      removeRemoteCanvasRenderer,
      ensureLocalRenderer
    },
    setCanvasKit,
    removeCanvasRenderer,
    addRemoteCanvasRenderer,
    removeRemoteCanvasRenderer,
    ensureLocalRenderer,
    releaseTextMeasurer,
    dispose
  }
}
