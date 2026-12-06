import type { CanvasKit } from '@open-pencil/canvaskit'
import type { ColorProfile } from '@open-pencil/scene-graph'

import type { SkiaRenderer } from '#core/canvas/renderer/skia'
import { getCanvasKit, setCanvasKitLocator } from '#core/canvaskit'
import { fontManager, type FontManager } from '#core/text/font/manager'

import { configureWorkerFonts } from './fonts'
import { createWorkerLiveImageStore, type WorkerLiveImageStore } from './live-images'
import { createWorkerTransientPreviewStore, type WorkerTransientPreviewStore } from './previews'
import type {
  WorkerCommand,
  WorkerFrameAck,
  WorkerFrameTelemetry,
  WorkerPlaceholders,
  WorkerRenderState,
  WorkerRuntimeAssets,
  WorkerTileMemory
} from './protocol'
import type { WorkerAllocatedSurface } from './surface-allocator'

/** Mutable render state tracked per attached worker surface. */
export interface WorkerSurfaceRecord {
  readonly surfaceId: string
  readonly documentId: string
  canvas: OffscreenCanvas | null
  allocated: WorkerAllocatedSurface | null
  renderer: SkiaRenderer | null
  latestRender: {
    documentRevision: number
    frameSequence: number
    state: WorkerRenderState
  } | null
  lastAck: WorkerFrameAck | null
  width: number
  height: number
  dpr: number
  documentColorSpace: ColorProfile
  wideGamutDisplay: boolean
  placeholders: WorkerPlaceholders
  memory: WorkerTileMemory | null
  previews: WorkerTransientPreviewStore
  liveImages: WorkerLiveImageStore
  profilerVisible: boolean
  suspended: boolean
  released: boolean
  contextLost: boolean
  dirty: boolean
  rafHandle: number | null
  pendingMountRequestId: number | null
  stopContextListeners: (() => void) | null
  generation: number
  disposed: boolean
}

/** Allocates a fresh {@link WorkerSurfaceRecord} from an `attach-surface` command. */
export function createWorkerSurfaceRecord(
  command: Extract<WorkerCommand, { type: 'attach-surface' }>
): WorkerSurfaceRecord {
  return {
    surfaceId: command.surfaceId,
    documentId: command.documentId,
    canvas: command.canvas ?? null,
    allocated: null,
    renderer: null,
    latestRender: null,
    lastAck: null,
    width: command.width,
    height: command.height,
    dpr: command.dpr,
    documentColorSpace: command.documentColorSpace,
    wideGamutDisplay: command.wideGamutDisplay,
    placeholders: command.placeholders ?? {
      stickyPlaceholder: null,
      connectorLabelPlaceholder: null
    },
    memory: command.memory ?? null,
    previews: createWorkerTransientPreviewStore(),
    liveImages: createWorkerLiveImageStore(),
    profilerVisible: false,
    suspended: false,
    released: false,
    contextLost: false,
    dirty: false,
    rafHandle: null,
    pendingMountRequestId: null,
    stopContextListeners: null,
    generation: 0,
    disposed: false
  }
}

/** Delay for fallback frame ticks when `requestAnimationFrame` is unavailable (headless Bun/Node). */
const HEADLESS_FRAME_DELAY_MS = 0

/** Loads CanvasKit inside the render worker with forwarded URLs and online font fetches disabled. */
export function defaultLoadCanvasKit(
  assets: WorkerRuntimeAssets,
  fonts: FontManager = fontManager
): Promise<CanvasKit> {
  setCanvasKitLocator(() => assets.canvasKitURL)
  // Font discovery and online fetches stay on the main thread; the worker only loads forwarded assets.
  configureWorkerFonts(fonts, assets.bundledFontURLs)
  return getCanvasKit()
}

/** Schedules the next worker animation frame using `requestAnimationFrame` or a zero-delay timer. */
export function defaultScheduleFrame(callback: () => void): number {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(() => callback())
  }
  return Number(setTimeout(callback, HEADLESS_FRAME_DELAY_MS))
}

/** Cancels a frame handle previously returned by {@link defaultScheduleFrame}. */
export function defaultCancelFrame(handle: number): void {
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(handle)
    return
  }
  clearTimeout(handle)
}

/** Returns `performance.timeOrigin` in milliseconds, or `0` when `performance` is unavailable. */
export function currentTimeOrigin(): number {
  return typeof performance !== 'undefined' ? performance.timeOrigin : 0
}

/** Whether `renderer` still has visible, background, or queued tile rasterization work. */
export function hasPendingTileWork(renderer: SkiaRenderer, interactive = false): boolean {
  return (
    !interactive &&
    (renderer.tiledScenePending ||
      renderer.tiledSceneBackgroundPending ||
      renderer.tiledScene.hasPendingWork())
  )
}

/** Copies localized canvas placeholder text onto `renderer`. */
export function applyPlaceholders(renderer: SkiaRenderer, placeholders: WorkerPlaceholders): void {
  renderer.stickyPlaceholder = placeholders.stickyPlaceholder
  renderer.connectorLabelPlaceholder = placeholders.connectorLabelPlaceholder
}

/** Builds a validated `frame-ack` payload describing `renderer`'s state after drawing `state`. */
export function buildFrameAck(
  surfaceId: string,
  documentRevision: number,
  frameSequence: number,
  state: WorkerRenderState,
  renderer: SkiaRenderer,
  telemetry?: WorkerFrameTelemetry
): WorkerFrameAck {
  return {
    type: 'frame-ack',
    surfaceId,
    pageId: state.currentPageId,
    documentRevision,
    frameSequence,
    renderVersion: state.renderVersion,
    sceneVersion: state.sceneVersion,
    navigationGeneration: state.navigation.generation,
    drawnView: { panX: state.panX, panY: state.panY, zoom: state.zoom },
    tiledSceneCovered: renderer.tiledSceneCovered,
    tiledScenePending: renderer.tiledScenePending,
    tiledSceneBackgroundPending: renderer.tiledSceneBackgroundPending,
    visibleTileProgress: renderer.tiledScene.visibleTileProgress,
    hasPendingWork: renderer.tiledScene.hasPendingWork(),
    ...(telemetry !== undefined && { telemetry })
  }
}
