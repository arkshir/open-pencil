import type { CanvasKit } from '@open-pencil/canvaskit'
import type { ColorProfile, SceneGraph } from '@open-pencil/scene-graph'
import { errorMessage } from '@open-pencil/std/errors'

import type { ImagePreviewDecoder } from '#core/canvas/images/previews'
import { SkiaRenderer } from '#core/canvas/renderer/skia'
import { getCanvasKit, setCanvasKitLocator } from '#core/canvaskit'
import { fontManager } from '#core/text/font/manager'

import { applyDocumentDeltaToSurfaces } from './deltas'
import { installWorkerImagePreviewDecoder } from './images'
import {
  parseWorkerCommand,
  type CanvasWorkerEndpoint,
  type WorkerCommand,
  type WorkerEvent,
  type WorkerPlaceholders,
  type WorkerRenderState,
  type WorkerRuntimeAssets,
  type WorkerTileMemory
} from './protocol'
import { hydrateWorkerRenderState, restoreWorkerGraphSnapshot } from './snapshot'
import {
  createWebGL2WorkerSurfaceAllocator,
  type WorkerAllocatedSurface,
  type WorkerSurfaceAllocator
} from './surface-allocator'

/** Delay for fallback frame ticks when `requestAnimationFrame` is unavailable (headless Bun/Node). */
const HEADLESS_FRAME_DELAY_MS = 0

/** Options for {@link createCanvasWorkerRuntime}. */
export interface CanvasWorkerRuntimeOptions {
  surfaceAllocator?: WorkerSurfaceAllocator
  loadCanvasKit?: (assets: WorkerRuntimeAssets) => Promise<CanvasKit>
  createImagePreviewDecoder?: () => ImagePreviewDecoder | null
  scheduleFrame?: (callback: () => void) => number
  cancelFrame?: (handle: number) => void
  onDispose?: () => void
}

/** Running worker runtime handle returned by {@link createCanvasWorkerRuntime}. */
export interface CanvasWorkerRuntime {
  dispose(): void
}

interface MirroredDocument {
  graph: SceneGraph
  revision: number
}

interface PendingRender {
  documentRevision: number
  frameSequence: number
  state: WorkerRenderState
}

interface WorkerSurfaceRecord {
  readonly surfaceId: string
  readonly documentId: string
  canvas: OffscreenCanvas | null
  allocated: WorkerAllocatedSurface | null
  renderer: SkiaRenderer | null
  latestRender: PendingRender | null
  documentColorSpace: ColorProfile
  wideGamutDisplay: boolean
  placeholders: WorkerPlaceholders
  memory: WorkerTileMemory | null
  suspended: boolean
  dirty: boolean
  rafHandle: number | null
  generation: number
  disposed: boolean
}

function defaultLoadCanvasKit(assets: WorkerRuntimeAssets): Promise<CanvasKit> {
  setCanvasKitLocator(() => assets.canvasKitURL)
  fontManager.setBundledFontLocator((file) => assets.bundledFontURLs[file] ?? `/${file}`)
  // Font discovery and online fetches stay on the main thread; the worker only loads forwarded assets.
  fontManager.setOnlineFontProviders({
    google: false,
    fontsource: false,
    bunny: false,
    fontshare: false
  })
  return getCanvasKit()
}

function defaultScheduleFrame(callback: () => void): number {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(() => callback())
  }
  return Number(setTimeout(callback, HEADLESS_FRAME_DELAY_MS))
}

function defaultCancelFrame(handle: number): void {
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(handle)
    return
  }
  clearTimeout(handle)
}

function currentTimeOrigin(): number {
  return typeof performance !== 'undefined' ? performance.timeOrigin : 0
}

function hasPendingTileWork(renderer: SkiaRenderer, interactive = false): boolean {
  return (
    !interactive &&
    (renderer.tiledScenePending ||
      renderer.tiledSceneBackgroundPending ||
      renderer.tiledScene.hasPendingWork())
  )
}

function applyPlaceholders(renderer: SkiaRenderer, placeholders: WorkerPlaceholders): void {
  renderer.stickyPlaceholder = placeholders.stickyPlaceholder
  renderer.connectorLabelPlaceholder = placeholders.connectorLabelPlaceholder
}

/**
 * Framework-neutral runtime handler attached inside the dedicated canvas render worker (or wired
 * directly to a loopback test port in headless Bun tests).
 */
export function createCanvasWorkerRuntime(
  endpoint: CanvasWorkerEndpoint,
  options: CanvasWorkerRuntimeOptions = {}
): CanvasWorkerRuntime {
  const surfaceAllocator = options.surfaceAllocator ?? createWebGL2WorkerSurfaceAllocator()
  const loadCanvasKit = options.loadCanvasKit ?? defaultLoadCanvasKit
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame
  const cancelFrame = options.cancelFrame ?? defaultCancelFrame

  let ck: CanvasKit | null = null
  let bootstrapPromise: Promise<CanvasKit> | null = null
  let disposed = false

  const documents = new Map<string, MirroredDocument>()
  const surfaces = new Map<string, WorkerSurfaceRecord>()

  function post(event: WorkerEvent): void {
    if (disposed) return
    endpoint.postMessage(event)
  }

  function cancelSurfaceFrame(record: WorkerSurfaceRecord): void {
    if (record.rafHandle === null) return
    cancelFrame(record.rafHandle)
    record.rafHandle = null
  }

  function requestSurfaceFrame(record: WorkerSurfaceRecord): void {
    if (
      disposed ||
      record.disposed ||
      record.suspended ||
      !record.renderer ||
      !record.latestRender ||
      record.rafHandle !== null
    ) {
      return
    }
    record.rafHandle = scheduleFrame(() => {
      record.rafHandle = null
      drawSurface(record)
    })
  }

  function drawSurface(record: WorkerSurfaceRecord): void {
    const renderer = record.renderer
    const pending = record.latestRender
    if (disposed || record.disposed || record.suspended || !renderer || !pending) return

    const doc = documents.get(record.documentId)
    if (!doc || doc.revision < pending.documentRevision) {
      record.dirty = true
      return
    }

    record.dirty = false
    try {
      const editorState = hydrateWorkerRenderState(pending.state)
      renderer.renderFromEditorState(
        editorState,
        doc.graph,
        null,
        pending.state.viewportWidth,
        pending.state.viewportHeight,
        pending.state.showRulers,
        'scene',
        pending.state.interactive,
        pending.state.dpr
      )
      post({
        type: 'frame-ack',
        surfaceId: record.surfaceId,
        pageId: pending.state.currentPageId,
        documentRevision: doc.revision,
        frameSequence: pending.frameSequence,
        renderVersion: pending.state.renderVersion,
        sceneVersion: pending.state.sceneVersion,
        navigationGeneration: pending.state.navigation.generation,
        drawnView: {
          panX: pending.state.panX,
          panY: pending.state.panY,
          zoom: pending.state.zoom
        },
        tiledSceneCovered: renderer.tiledSceneCovered,
        tiledScenePending: renderer.tiledScenePending,
        tiledSceneBackgroundPending: renderer.tiledSceneBackgroundPending,
        visibleTileProgress: renderer.tiledScene.visibleTileProgress,
        hasPendingWork: renderer.tiledScene.hasPendingWork()
      })
      if (hasPendingTileWork(renderer, pending.state.interactive)) {
        requestSurfaceFrame(record)
      }
    } catch (error) {
      post({
        type: 'worker-error',
        surfaceId: record.surfaceId,
        error: errorMessage(error)
      })
    }
  }

  function unmountSurface(record: WorkerSurfaceRecord): void {
    record.generation++
    cancelSurfaceFrame(record)
    const renderer = record.renderer
    const allocated = record.allocated
    record.renderer = null
    record.allocated = null
    if (renderer && !renderer.isDestroyed()) renderer.destroy()
    allocated?.releaseContext()
  }

  async function mountSurface(
    record: WorkerSurfaceRecord,
    requestId: number,
    width: number,
    height: number
  ): Promise<void> {
    unmountSurface(record)
    const generation = record.generation
    if (!ck) {
      post({
        type: 'surface-error',
        requestId,
        surfaceId: record.surfaceId,
        error: 'CanvasKit is not bootstrapped inside the render worker'
      })
      return
    }

    const allocated = surfaceAllocator.create(ck, {
      canvas: record.canvas,
      width,
      height,
      documentColorSpace: record.documentColorSpace,
      wideGamutDisplay: record.wideGamutDisplay
    })
    if (!allocated) {
      post({
        type: 'surface-error',
        requestId,
        surfaceId: record.surfaceId,
        error: 'WebGL2 surface is unavailable in the render worker'
      })
      return
    }

    const renderer = new SkiaRenderer(ck, allocated.surface, allocated.glContext)
    const wakePreview = () => {
      record.dirty = true
      requestSurfaceFrame(record)
    }
    installWorkerImagePreviewDecoder(renderer, wakePreview, options.createImagePreviewDecoder)
    renderer.presentationColorSpace = allocated.presentation
    renderer.tracksSceneSettlement = true
    applyPlaceholders(renderer, record.placeholders)
    if (record.memory) renderer.tiledScene.setMemory(record.memory)

    record.allocated = allocated
    record.renderer = renderer

    try {
      await renderer.loadFonts(() => {
        record.dirty = true
        requestSurfaceFrame(record)
      })
    } catch (error) {
      if (record.generation === generation) unmountSurface(record)
      if (!disposed && !record.disposed && record.generation === generation + 1) {
        post({
          type: 'surface-error',
          requestId,
          surfaceId: record.surfaceId,
          error: errorMessage(error)
        })
      }
      return
    }

    if (disposed || record.disposed || record.generation !== generation) return
    post({
      type: 'surface-ready',
      requestId,
      surfaceId: record.surfaceId,
      presentation: allocated.presentation
    })
    if (record.latestRender) {
      record.dirty = true
      requestSurfaceFrame(record)
    }
  }

  async function handleBootstrap(requestId: number, assets: WorkerRuntimeAssets): Promise<void> {
    try {
      if (!bootstrapPromise) {
        const loading = loadCanvasKit(assets).then((loaded) => {
          ck = loaded
          return loaded
        })
        bootstrapPromise = loading
        loading.catch(() => {
          if (bootstrapPromise === loading) bootstrapPromise = null
        })
      }
      await bootstrapPromise
      post({
        type: 'bootstrap-ready',
        requestId,
        workerTimeOrigin: currentTimeOrigin()
      })
    } catch (error) {
      post({
        type: 'bootstrap-error',
        requestId,
        error: errorMessage(error)
      })
    }
  }

  function handleSetDocument(command: Extract<WorkerCommand, { type: 'set-document' }>): void {
    const graph = restoreWorkerGraphSnapshot(command.snapshot)
    documents.set(command.documentId, { graph, revision: command.documentRevision })
    for (const record of surfaces.values()) {
      if (record.documentId !== command.documentId || !record.renderer) continue
      record.renderer.tiledScene.invalidateStructure()
      record.renderer.invalidateAllPictures()
      record.dirty = true
      if (record.latestRender && graph.getNode(record.latestRender.state.currentPageId)) {
        requestSurfaceFrame(record)
      }
    }
  }

  function handleAttachSurface(command: Extract<WorkerCommand, { type: 'attach-surface' }>): void {
    const existing = surfaces.get(command.surfaceId)
    if (existing) {
      existing.disposed = true
      unmountSurface(existing)
    }
    const record: WorkerSurfaceRecord = {
      surfaceId: command.surfaceId,
      documentId: command.documentId,
      canvas: command.canvas ?? null,
      allocated: null,
      renderer: null,
      latestRender: null,
      documentColorSpace: command.documentColorSpace,
      wideGamutDisplay: command.wideGamutDisplay,
      placeholders: command.placeholders ?? {
        stickyPlaceholder: null,
        connectorLabelPlaceholder: null
      },
      memory: command.memory ?? null,
      suspended: false,
      dirty: false,
      rafHandle: null,
      generation: 0,
      disposed: false
    }
    surfaces.set(command.surfaceId, record)
    void mountSurface(record, command.requestId, command.width, command.height)
  }

  function handleRestoreSurface(
    command: Extract<WorkerCommand, { type: 'restore-surface' }>
  ): void {
    const record = surfaces.get(command.surfaceId)
    if (!record || record.disposed) {
      post({
        type: 'surface-error',
        requestId: command.requestId,
        surfaceId: command.surfaceId,
        error: `Worker surface "${command.surfaceId}" cannot be restored because it is not retained`
      })
      return
    }
    record.documentColorSpace = command.documentColorSpace
    record.wideGamutDisplay = command.wideGamutDisplay
    if (command.placeholders) record.placeholders = command.placeholders
    if (command.memory) record.memory = command.memory
    void mountSurface(record, command.requestId, command.width, command.height)
  }

  function handleResizeSurface(command: Extract<WorkerCommand, { type: 'resize-surface' }>): void {
    const record = surfaces.get(command.surfaceId)
    if (!ck || !record || record.disposed || !record.renderer || !record.allocated) return

    if (command.documentColorSpace) record.documentColorSpace = command.documentColorSpace
    if (command.wideGamutDisplay !== undefined) record.wideGamutDisplay = command.wideGamutDisplay

    const request = {
      canvas: record.canvas,
      width: command.width,
      height: command.height,
      documentColorSpace: record.documentColorSpace,
      wideGamutDisplay: record.wideGamutDisplay
    }
    const previous = record.allocated
    const next =
      surfaceAllocator.resize?.(ck, previous, request) ?? surfaceAllocator.create(ck, request)
    if (!next) {
      post({ type: 'surface-presentation', surfaceId: record.surfaceId, presentation: null })
      post({
        type: 'worker-error',
        surfaceId: record.surfaceId,
        error: 'Failed to resize WebGL2 surface in the render worker'
      })
      return
    }

    record.renderer.presentationColorSpace = next.presentation
    record.renderer.replaceSurface(next.surface, { sameContext: next.sameContext })
    if (!next.sameContext) previous.releaseContext()
    record.allocated = next
    if (next.presentation !== previous.presentation) {
      post({
        type: 'surface-presentation',
        surfaceId: record.surfaceId,
        presentation: next.presentation
      })
    }
    record.dirty = true
    requestSurfaceFrame(record)
  }

  function activeSurface(surfaceId: string): WorkerSurfaceRecord | null {
    const record = surfaces.get(surfaceId)
    return record && !record.disposed ? record : null
  }

  function handleDetachSurface(surfaceId: string): void {
    const record = surfaces.get(surfaceId)
    if (!record) return
    record.disposed = true
    unmountSurface(record)
    record.canvas = null
    surfaces.delete(surfaceId)
  }

  function handleRender(command: Extract<WorkerCommand, { type: 'render' }>): void {
    const record = activeSurface(command.surfaceId)
    if (!record) return
    record.latestRender = {
      documentRevision: command.documentRevision,
      frameSequence: command.frameSequence,
      state: command.state
    }
    if (command.suspended !== undefined) record.suspended = command.suspended
    record.dirty = true
    if (record.suspended) cancelSurfaceFrame(record)
    else requestSurfaceFrame(record)
  }

  function handleSetSuspended(command: Extract<WorkerCommand, { type: 'set-suspended' }>): void {
    const record = activeSurface(command.surfaceId)
    if (!record) return
    record.suspended = command.suspended
    if (record.suspended) {
      cancelSurfaceFrame(record)
    } else if (
      record.dirty ||
      (record.renderer &&
        hasPendingTileWork(record.renderer, record.latestRender?.state.interactive))
    ) {
      requestSurfaceFrame(record)
    }
  }

  function handleSetTileMemory(command: Extract<WorkerCommand, { type: 'set-tile-memory' }>): void {
    const record = activeSurface(command.surfaceId)
    if (!record) return
    record.memory = command.memory
    record.renderer?.tiledScene.setMemory(command.memory)
  }

  function handleSetPlaceholders(
    command: Extract<WorkerCommand, { type: 'set-placeholders' }>
  ): void {
    const record = activeSurface(command.surfaceId)
    if (!record) return
    record.placeholders = command.placeholders
    if (!record.renderer) return
    applyPlaceholders(record.renderer, command.placeholders)
    record.renderer.invalidateAllPictures()
    record.dirty = true
    requestSurfaceFrame(record)
  }

  function handleCommand(command: WorkerCommand): void {
    switch (command.type) {
      case 'bootstrap':
        void handleBootstrap(command.requestId, command.assets)
        return
      case 'set-document':
        handleSetDocument(command)
        return
      case 'apply-delta':
        applyDocumentDeltaToSurfaces(
          documents.get(command.documentId),
          surfaces.values(),
          command,
          requestSurfaceFrame
        )
        return
      case 'dispose-document':
        documents.delete(command.documentId)
        return
      case 'attach-surface':
        handleAttachSurface(command)
        return
      case 'resize-surface':
        handleResizeSurface(command)
        return
      case 'release-surface': {
        const record = activeSurface(command.surfaceId)
        if (record) unmountSurface(record)
        return
      }
      case 'restore-surface':
        handleRestoreSurface(command)
        return
      case 'detach-surface':
        handleDetachSurface(command.surfaceId)
        return
      case 'render':
        handleRender(command)
        return
      case 'set-suspended':
        handleSetSuspended(command)
        return
      case 'set-tile-memory':
        handleSetTileMemory(command)
        return
      case 'set-placeholders':
        handleSetPlaceholders(command)
        return
      case 'set-profiler-visible':
        surfaces.get(command.surfaceId)?.renderer?.profiler.setVisible(command.visible)
        return
      case 'dispose':
        dispose()
        options.onDispose?.()
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    endpoint.onmessage = null
    for (const record of surfaces.values()) {
      record.disposed = true
      unmountSurface(record)
      record.canvas = null
    }
    surfaces.clear()
    documents.clear()
  }

  endpoint.onmessage = (event: MessageEvent<unknown>) => {
    if (disposed) return
    const command = parseWorkerCommand(event.data)
    if (!command) {
      post({ type: 'worker-error', error: 'Invalid canvas worker command payload' })
      return
    }
    handleCommand(command)
  }
  endpoint.start?.()
  // Module workers with top-level `await` (e.g. WASM dependencies) can drain queued messages
  // before `self.onmessage` installs; announcing readiness lets the host re-send an in-flight
  // `bootstrap` command without requiring scripted test endpoints to emit this event.
  post({ type: 'worker-ready' })

  return { dispose }
}
