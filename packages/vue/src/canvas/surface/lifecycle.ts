import { useDocumentVisibility, useMediaQuery } from '@vueuse/core'
import { onActivated, onDeactivated, onScopeDispose, watch } from 'vue'
import type { Ref } from 'vue'

import type { CanvasKit } from '@open-pencil/canvaskit'
import type { Editor } from '@open-pencil/core'
import { createImagePreviewDecoder, SkiaRenderer } from '@open-pencil/core/canvas'
import type { ColorProfile } from '@open-pencil/scene-graph'

import { supportsWideGamutPresentation } from '#vue/canvas/surface/color-space'
import {
  makeGLSurface,
  releaseWebGLContext,
  sizeCanvas,
  type CanvasGLContext,
  type CanvasGLHandle
} from '#vue/canvas/surface/gl-surface'
import { useCanvasKitLoader } from '#vue/canvas/surface/kit-loader'
import { createCanvasOriginTracker } from '#vue/canvas/surface/origin'
import { createPresentationReporter } from '#vue/canvas/surface/presented'
import { createCanvasRenderLoop } from '#vue/canvas/surface/render-loop'
import { useCanvasResizeObserver } from '#vue/canvas/surface/resize-observer'
import { createShaderRasterizer } from '#vue/canvas/surface/shader/rasterizer'
import type { UseCanvasOptions } from '#vue/canvas/surface/types'
import { createWorkerCanvasSurface } from '#vue/canvas/surface/worker-surface'
import { messageStores } from '#vue/i18n'

/**
 * The device's memory in bytes where the browser reports it. Browsers round it and stop at 8 GB,
 * which means at least that much, so a device at the cap is treated as unknown.
 */
function reportedDeviceMemory(): number | undefined {
  if (typeof navigator === 'undefined') return undefined
  // Chromium's Device Memory API; WebKit and Firefox leave it out.
  const gigabytes: unknown = Reflect.get(navigator, 'deviceMemory')
  if (
    typeof gigabytes !== 'number' ||
    !Number.isFinite(gigabytes) ||
    gigabytes <= 0 ||
    gigabytes >= 8
  ) {
    return undefined
  }
  return gigabytes * 1024 ** 3
}

type SurfaceManagerState = {
  renderer: SkiaRenderer | null
  glContext: CanvasGLContext | null
  glHandle: CanvasGLHandle | null
  /** The canvas the WebGL context belongs to, kept until the context is released. */
  glCanvas: HTMLCanvasElement | null
  presentation: ColorProfile | null
}

export function createCanvasSurfaceManager({
  editor,
  canvasRef,
  options,
  getCanvasKit,
  isDestroyed,
  shouldShowRulers,
  isWideGamutDisplay = supportsWideGamutPresentation
}: {
  editor: Editor
  canvasRef: { value: HTMLCanvasElement | null }
  options: UseCanvasOptions | undefined
  getCanvasKit: () => CanvasKit | null
  isDestroyed: () => boolean
  shouldShowRulers: () => boolean
  isWideGamutDisplay?: () => boolean
}) {
  const state: SurfaceManagerState = {
    renderer: null,
    glContext: null,
    glHandle: null,
    glCanvas: null,
    presentation: null
  }

  const origin = createCanvasOriginTracker(options?.onViewportMove)

  // The scene of an editing canvas shows an empty sticky note's placeholder, and every layer an
  // empty connector label's while it is typed into, as the overlays draw the text being edited,
  // in the interface language, and draws them again when the language changes.
  const showsStickyPlaceholder = options?.layer !== 'overlays'
  let stickyPlaceholder: string = messageStores.editor.get().stickyPlaceholder
  let connectorLabelPlaceholder: string = messageStores.editor.get().connectorLabelPlaceholder
  const stopPlaceholders = messageStores.editor.subscribe((messages) => {
    if (
      messages.stickyPlaceholder === stickyPlaceholder &&
      messages.connectorLabelPlaceholder === connectorLabelPlaceholder
    ) {
      return
    }
    ;({ stickyPlaceholder, connectorLabelPlaceholder } = messages)
    if (workerSurface.isActive()) {
      workerSurface.setPlaceholders(currentPlaceholders())
      return
    }
    if (!state.renderer) return
    showPlaceholders(state.renderer)
    editor.requestRender()
  })

  function currentPlaceholders() {
    return {
      stickyPlaceholder: showsStickyPlaceholder ? stickyPlaceholder : null,
      connectorLabelPlaceholder
    }
  }

  function showPlaceholders(renderer: SkiaRenderer) {
    renderer.connectorLabelPlaceholder = connectorLabelPlaceholder
    if (showsStickyPlaceholder) renderer.stickyPlaceholder = stickyPlaceholder
  }

  function currentTileMemory() {
    return {
      deviceBytes: reportedDeviceMemory(),
      hidden: document.visibilityState === 'hidden'
    }
  }

  /**
   * Tells the renderer's tiles what memory they share: a share of the device's where the browser
   * reports it, and only what the canvas showed last while the page is hidden.
   */
  function applyTileMemory() {
    const memory = currentTileMemory()
    if (workerSurface.isActive()) {
      workerSurface.setTileMemory(memory)
      return
    }
    state.renderer?.tiledScene.setMemory(memory)
  }

  /** Releases the Skia context and the WebGL context CanvasKit registered for this canvas. */
  function releaseGLContext() {
    state.glContext?.delete()
    state.glContext = null
    const ck = getCanvasKit()
    if (ck && state.glHandle !== null) releaseWebGLContext(ck, state.glHandle, state.glCanvas)
    state.glHandle = null
    state.glCanvas = null
  }

  function createSurface(
    canvas: HTMLCanvasElement,
    { reloadFonts = false }: { reloadFonts?: boolean } = {}
  ): boolean {
    const ck = getCanvasKit()
    if (!ck) return false
    canvas.dataset.renderThread = 'main'

    if (state.renderer) editor.removeCanvasRenderer(state.renderer)
    state.renderer?.destroy()
    state.renderer = null
    releaseGLContext()

    origin.place(sizeCanvas(canvas, editor, options?.onViewportResize))

    const result = makeGLSurface(
      ck,
      canvas,
      options,
      state.glContext,
      editor.graph.documentColorSpace
    )
    state.glContext = result.glContext
    state.glHandle = result.glHandle
    state.glCanvas = result.glHandle === null ? null : canvas
    state.presentation = result.presentation
    options?.onPresentation?.(result.presentation)
    const surface = result.surface
    if (!surface) {
      canvas.dataset.surfaceError = 'webgl'
      return false
    }

    const glCtx = canvas.getContext('webgl2') ?? null
    state.renderer = new SkiaRenderer(ck, surface, glCtx)
    state.renderer.images.onPreviewReady = () => renderLoop.markDirty()
    state.renderer.images.previews.setDecoder(createImagePreviewDecoder())
    state.renderer.presentationColorSpace = result.presentation ?? 'srgb'
    state.renderer.tracksSceneSettlement = options?.layer !== 'overlays'
    showPlaceholders(state.renderer)
    applyTileMemory()
    editor.setCanvasKit(ck, state.renderer)
    // The scene surface draws shader frames; an overlay surface has none to draw.
    if (options?.layer !== 'overlays' && !editor.hasShaderRasterizer())
      editor.setShaderRasterizer(createShaderRasterizer())
    canvas.dataset.ready = '1'

    // When the surface is recreated after a resize fallback, destroyRenderer
    // has cleared the module-level fontProvider — the new renderer must reload.
    // On initial mount, kit-loader.init() handles loadFonts, so skip here.
    if (reloadFonts && !isDestroyed()) {
      void state.renderer.loadFonts(renderNow).then(() => {
        if (!isDestroyed()) renderNow()
        return undefined
      })
    }
    return true
  }

  const reportPresented = createPresentationReporter(editor, options)

  const workerSurface = createWorkerCanvasSurface({
    editor,
    options,
    isDestroyed,
    shouldShowRulers,
    placeOrigin: (point) => origin.place(point),
    reportPresented,
    getPlaceholders: currentPlaceholders,
    getTileMemory: currentTileMemory,
    isWideGamutDisplay
  })

  /** UI floating over the canvas this frame, which edge-pinned overlays avoid. */
  function overlayObstacles() {
    return options?.getOverlayObstacles?.() ?? []
  }

  /** Tiles still to render, visible or in the background: the next frame continues them. */
  function tileWorkPending(renderer: SkiaRenderer): boolean {
    return renderer.tiledScenePending || renderer.tiledSceneBackgroundPending
  }

  function renderWorkerNow() {
    workerSurface.renderNow()
    renderLoop.markRendered()
    if (options?.shouldSuspendRender?.() === true) renderLoop.markDirty()
  }

  function renderNow() {
    if (isDestroyed()) return
    if (workerSurface.isActive()) {
      renderWorkerNow()
      return
    }
    if (!state.renderer) return
    state.renderer.overlayObstacles = overlayObstacles()
    const view = options?.getRenderState?.() ?? editor.state
    state.renderer.renderFromEditorState(
      view,
      editor.graph,
      editor.textEditor,
      canvasRef.value?.clientWidth ?? 0,
      canvasRef.value?.clientHeight ?? 0,
      shouldShowRulers(),
      options?.layer ?? 'full',
      editor.isInteractiveEditing()
    )
    renderLoop.markRendered()
    options?.onFrame?.({ panX: view.panX, panY: view.panY, zoom: view.zoom })
    reportPresented(state.renderer)
    if (options?.layer === 'scene' && tileWorkPending(state.renderer)) {
      renderLoop.markDirty()
    }
  }

  const renderLoop = createCanvasRenderLoop(editor, renderNow, {
    layer: options?.layer,
    getRenderState: options?.getRenderState,
    shouldSuspendRender: options?.shouldSuspendRender,
    onSuspendedChange: (suspended) => workerSurface.setSuspended(suspended)
  })

  function resizeCanvas(canvas: HTMLCanvasElement) {
    if (released || workerSurface.isAwaitingRemount()) return
    if (workerSurface.isTransferred()) {
      workerSurface.resize(canvas)
      return
    }
    const ck = getCanvasKit()
    if (!ck || !state.renderer) {
      createSurface(canvas)
      return
    }

    origin.place(sizeCanvas(canvas, editor, options?.onViewportResize))

    const result = makeGLSurface(
      ck,
      canvas,
      options,
      state.glContext,
      editor.graph.documentColorSpace
    )
    state.glContext = result.glContext
    state.presentation = result.presentation
    options?.onPresentation?.(result.presentation)
    const surface = result.surface
    if (!surface) {
      console.warn('Falling back to full surface recreation after resize')
      createSurface(canvas, { reloadFonts: true })
      return
    }
    // Tiles are drawn in the document's color space, whatever the screen presents, so only a new
    // context starts them over.
    state.renderer.presentationColorSpace = result.presentation ?? 'srgb'
    state.renderer.replaceSurface(surface, { sameContext: result.glHandle === null })
    renderNow()
  }

  const wantsWideGamut = () =>
    editor.graph.documentColorSpace === 'display-p3' && isWideGamutDisplay()

  /** A P3 document needs the P3 surface, and vice versa; documents arrive after mount. */
  function refreshPresentation() {
    if (isDestroyed() || workerSurface.isAwaitingRemount()) return
    const canvas = canvasRef.value
    if (!canvas) return
    const currentPresentation = workerSurface.isTransferred()
      ? workerSurface.getPresentation()
      : state.presentation
    if (
      currentPresentation !== null &&
      wantsWideGamut() === (currentPresentation === 'display-p3')
    ) {
      return
    }
    if (workerSurface.isTransferred()) {
      workerSurface.resize(canvas)
      return
    }
    createSurface(canvas, { reloadFonts: true })
  }

  const stopPresentationRefresh = editor.onEditorEvent('graph:replaced', refreshPresentation)
  const stopColorSpaceRefresh = editor.onEditorEvent(
    'document:color-space-changed',
    refreshPresentation
  )

  /**
   * Whether the canvas gave up its renderer while its editor is kept hidden, as a host keeps a
   * tab's editor another tab replaced. A hidden canvas holds no WebGL context or tiles, and a
   * resize, which a hidden canvas reports as it leaves the page, makes none.
   */
  let released = false

  function release() {
    if (released) return
    released = true
    if (workerSurface.isTransferred()) {
      workerSurface.release(canvasRef.value)
      return
    }
    if (state.renderer) editor.removeCanvasRenderer(state.renderer)
    state.renderer?.destroy()
    state.renderer = null
    releaseGLContext()
    if (canvasRef.value) delete canvasRef.value.dataset.ready
  }

  /** Draws again on `canvas` after `release`, its fonts loaded again with the new renderer. */
  function restore(canvas: HTMLCanvasElement) {
    if (!released) return
    released = false
    if (workerSurface.isAwaitingRemount()) return
    if (workerSurface.isTransferred()) {
      void workerSurface.restore(canvas).then((restored) => {
        if (restored && !isDestroyed()) renderLoop.markDirty()
        return undefined
      })
      return
    }
    if (state.renderer && state.glCanvas === canvas) return
    if (createSurface(canvas, { reloadFonts: true })) renderLoop.markDirty()
  }

  function destroy() {
    stopPlaceholders()
    stopPresentationRefresh()
    stopColorSpaceRefresh()
    renderLoop.pause()
    workerSurface.destroy()
    if (state.renderer) editor.removeCanvasRenderer(state.renderer)
    state.renderer?.destroy()
    releaseGLContext()
  }

  return {
    startWorker: workerSurface.start,
    isWorkerActive: workerSurface.isActive,
    isAwaitingRemount: workerSurface.isAwaitingRemount,
    consumeRemount: workerSurface.consumeRemount,
    createSurface,
    resizeCanvas,
    renderNow,
    release,
    restore,
    destroy,
    markDirty: () => renderLoop.markDirty(),
    setSuspended: workerSurface.setSuspended,
    refreshPresentation,
    applyTileMemory,
    getRenderer: () => state.renderer,
    getWorkerLiveImageSink: workerSurface.getLiveImageSink,
    onWorkerRestored: workerSurface.onRestored,
    getPresentation: () =>
      workerSurface.isActive() ? workerSurface.getPresentation() : state.presentation
  }
}

export function useCanvasSurfaceLifecycle({
  canvasRef,
  surface,
  setCanvasKit,
  getCanvasKitValue,
  lifecycle,
  shouldSuspendRender,
  onReady,
  onFailed
}: {
  canvasRef: Ref<HTMLCanvasElement | null>
  surface: ReturnType<typeof createCanvasSurfaceManager>
  setCanvasKit: (ck: CanvasKit | null) => void
  getCanvasKitValue: () => CanvasKit | null
  lifecycle: { destroyed: boolean }
  shouldSuspendRender?: () => boolean
  onReady?: () => void
  onFailed?: (error: unknown) => void
}) {
  useCanvasKitLoader({
    canvasRef,
    lifecycle,
    setCanvasKit,
    startWorker: surface.startWorker,
    shouldReinitOnCanvasSwap: surface.isAwaitingRemount,
    onCanvasSwapReinit: surface.consumeRemount,
    createSurface: surface.createSurface,
    loadFonts: () => surface.getRenderer()?.loadFonts(surface.renderNow),
    renderNow: surface.renderNow,
    onReady,
    onFailed
  })

  const { cancelResize } = useCanvasResizeObserver({
    canvasRef,
    isReady: () => getCanvasKitValue() !== null || surface.isWorkerActive(),
    resizeCanvas: surface.resizeCanvas
  })

  const ownerWindow = canvasRef.value?.ownerDocument.defaultView ?? undefined
  const ownerDocument =
    canvasRef.value?.ownerDocument ?? (typeof document === 'undefined' ? undefined : document)
  // A hidden page draws nothing, so its tiles shrink to what it showed last until it is back.
  watch(useDocumentVisibility(ownerDocument ? { document: ownerDocument } : undefined), () =>
    surface.applyTileMemory()
  )
  // Moving between an sRGB display and a Display-P3 display can happen without a DPR change.
  watch(useMediaQuery('(color-gamut: p3)', ownerWindow ? { window: ownerWindow } : undefined), () =>
    surface.refreshPresentation()
  )
  // Forward reactive suspension toggles immediately so autonomous worker background frames pause.
  if (shouldSuspendRender) {
    watch(
      () => shouldSuspendRender(),
      (suspended) => surface.setSuspended(suspended)
    )
  }

  // An editor kept hidden, as a tab another tab replaced, gives its GPU memory back until shown.
  onDeactivated(() => {
    if (!lifecycle.destroyed) surface.release()
  })
  onActivated(() => {
    const canvas = canvasRef.value
    if (canvas && !lifecycle.destroyed) surface.restore(canvas)
  })

  onScopeDispose(() => {
    lifecycle.destroyed = true
    cancelResize()
    surface.destroy()
  })
}
