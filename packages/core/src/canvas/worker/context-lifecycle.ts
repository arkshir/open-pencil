import type { CanvasKit } from '@open-pencil/canvaskit'
import type { ColorProfile, SceneGraph } from '@open-pencil/scene-graph'
import { errorMessage } from '@open-pencil/std/errors'

import type { ImagePreviewDecoder } from '#core/canvas/images/previews'
import { SkiaRenderer } from '#core/canvas/renderer/skia'
import { bitmapDimensions } from '#core/canvas/webgl'

import { applyPlaceholders, type WorkerSurfaceRecord } from './defaults'
import type { WorkerFontDocumentLike } from './fonts'
import { installWorkerImagePreviewDecoder } from './images'
import {
  applySurfaceDimensions,
  resizeWorkerSurface,
  syncSurfaceDocumentColorSpace
} from './presentation'
import type { WorkerCommand, WorkerEvent } from './protocol'
import type { WorkerAllocatedSurface, WorkerSurfaceAllocator } from './surface-allocator'

/** Worker-side mirrored document entry with deferred disposal while surfaces remain attached. */
export interface MirroredDocumentRecord extends WorkerFontDocumentLike {
  disposeWhenUnused: boolean
}

/**
 * Drops `documentId` and clears its mirrored image references once no active surface references it.
 * If another surface still references `documentId`, marks it for disposal when that last surface
 * detaches.
 */
export function releaseMirroredDocument(
  documents: Map<string, MirroredDocumentRecord>,
  surfaces: Iterable<{ readonly documentId: string; readonly disposed: boolean }>,
  documentId: string
): boolean {
  const doc = documents.get(documentId)
  if (!doc) return false
  for (const surface of surfaces) {
    if (!surface.disposed && surface.documentId === documentId) {
      doc.disposeWhenUnused = true
      return false
    }
  }
  doc.graph.images.clear()
  documents.delete(documentId)
  return true
}

/** Minimal `EventTarget` surface satisfied by `OffscreenCanvas` for WebGL context-loss events. */
export interface ContextLossTarget {
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
}

/** Callbacks invoked when an `OffscreenCanvas` loses or restores its WebGL context. */
export interface ContextLossHandlers {
  onContextLost: () => void
  onContextRestored: () => void
}

/**
 * Attaches `webglcontextlost` (calling `event.preventDefault()` so the browser allows restoration)
 * and `webglcontextrestored` listeners to `target`. Returns a disposer removing both listeners.
 */
export function attachCanvasContextListeners(
  target: ContextLossTarget | null | undefined,
  handlers: ContextLossHandlers
): () => void {
  if (!target || typeof target.addEventListener !== 'function') return () => undefined
  const handleLost = (event: Event) => {
    event.preventDefault()
    handlers.onContextLost()
  }
  const handleRestored = () => handlers.onContextRestored()
  target.addEventListener('webglcontextlost', handleLost)
  target.addEventListener('webglcontextrestored', handleRestored)
  return () => {
    target.removeEventListener('webglcontextlost', handleLost)
    target.removeEventListener('webglcontextrestored', handleRestored)
  }
}

/** Whether `glContext` already reports loss before `webglcontextlost` is delivered. */
export function isWebGLContextLost(glContext: WebGL2RenderingContext | null): boolean {
  return glContext?.isContextLost() === true
}

/** Attaches context-loss and restoration handlers to `record.canvas` respecting release/disposal state. */
export function bindSurfaceContextLifecycle(
  record: WorkerSurfaceRecord,
  lifecycle: {
    isRuntimeDisposed: () => boolean
    unmount: (record: WorkerSurfaceRecord) => void
    remount: (record: WorkerSurfaceRecord) => void
  }
): void {
  record.stopContextListeners = attachCanvasContextListeners(record.canvas, {
    onContextLost() {
      if (lifecycle.isRuntimeDisposed() || record.disposed || record.released || record.contextLost)
        return
      record.contextLost = true
      lifecycle.unmount(record)
    },
    onContextRestored() {
      if (
        lifecycle.isRuntimeDisposed() ||
        record.disposed ||
        record.released ||
        !record.contextLost
      ) {
        return
      }
      lifecycle.remount(record)
    }
  })
}

/** Posts `surface-error` for explicit mount requests, or `surface-presentation: null` + `worker-error` for context restore failures. */
export function postMountError(
  post: (event: WorkerEvent) => void,
  record: WorkerSurfaceRecord,
  requestId: number | null,
  error: string
): void {
  record.pendingMountRequestId = null
  if (requestId !== null) {
    post({ type: 'surface-error', requestId, surfaceId: record.surfaceId, error })
    return
  }
  post({ type: 'surface-presentation', surfaceId: record.surfaceId, presentation: null })
  post({ type: 'worker-error', surfaceId: record.surfaceId, error })
}

/** Posts `surface-ready` for explicit mount requests, or `surface-presentation` + `surface-restored` after context restore. */
export function postMountReady(
  post: (event: WorkerEvent) => void,
  record: WorkerSurfaceRecord,
  requestId: number | null,
  presentation: ColorProfile
): void {
  record.contextLost = false
  record.pendingMountRequestId = null
  const { surfaceId } = record
  if (requestId !== null) {
    post({ type: 'surface-ready', requestId, surfaceId, presentation })
    return
  }
  post({ type: 'surface-presentation', surfaceId, presentation })
  post({ type: 'surface-restored', surfaceId, presentation })
}

/** Updates a retained surface record from a `restore-surface` command before remounting. */
export function prepareSurfaceRestore(
  record: WorkerSurfaceRecord,
  command: Extract<WorkerCommand, { type: 'restore-surface' }>
): void {
  record.released = false
  record.contextLost = false
  record.width = command.width
  record.height = command.height
  record.dpr = command.dpr
  record.documentColorSpace = command.documentColorSpace
  record.wideGamutDisplay = command.wideGamutDisplay
  if (command.placeholders) record.placeholders = command.placeholders
  if (command.memory) record.memory = command.memory
}

/**
 * Resizes `record` while storing pending dimensions across context loss and suppressing spurious
 * `worker-error` events caused by a lost WebGL context before `webglcontextlost` is delivered.
 */
export function resizeWorkerSurfaceGuarded(
  ck: CanvasKit | null,
  allocator: WorkerSurfaceAllocator,
  record: WorkerSurfaceRecord,
  command: Extract<WorkerCommand, { type: 'resize-surface' }>,
  post: (event: WorkerEvent) => void
): boolean {
  if (!ck || record.disposed) return false
  const previousGl = record.allocated?.glContext ?? null
  if (record.contextLost || isWebGLContextLost(previousGl)) {
    applySurfaceDimensions(record, command)
    return false
  }
  return resizeWorkerSurface(ck, allocator, record, command, (event) => {
    const isFailure =
      event.type === 'worker-error' ||
      (event.type === 'surface-presentation' && event.presentation === null)
    if (isFailure && isWebGLContextLost(previousGl)) return
    post(event)
  })
}

/** Tears down `record`'s active renderer, previews, live images, and GPU context allocation. */
export function unmountWorkerSurface(
  record: WorkerSurfaceRecord,
  cancelFrame: (record: WorkerSurfaceRecord) => void
): void {
  record.generation++
  cancelFrame(record)
  const renderer = record.renderer
  const allocated = record.allocated
  record.renderer = null
  record.allocated = null
  record.lastAck = null
  record.previews.clear(renderer)
  record.liveImages.reset()
  if (renderer && !renderer.isDestroyed()) renderer.destroy()
  allocated?.releaseContext()
}

/**
 * Re-binds and invalidates every surface mirroring `documentId` after a `set-document` snapshot,
 * deferring WebGL color-space reconfiguration while a surface's context is lost.
 */
export function syncSurfacesAfterDocumentReplace(params: {
  ck: CanvasKit | null
  allocator: WorkerSurfaceAllocator
  surfaces: Iterable<WorkerSurfaceRecord>
  documentId: string
  graph: SceneGraph
  post: (event: WorkerEvent) => void
  scheduleRedraw: (record: WorkerSurfaceRecord) => void
}): void {
  const { ck, allocator, surfaces, documentId, graph, post, scheduleRedraw } = params
  for (const record of surfaces) {
    if (record.documentId !== documentId) continue
    if (record.contextLost || isWebGLContextLost(record.allocated?.glContext ?? null)) {
      record.documentColorSpace = graph.documentColorSpace
      record.dirty = true
      continue
    }
    if (!record.renderer) {
      record.documentColorSpace = graph.documentColorSpace
      continue
    }
    syncSurfaceDocumentColorSpace(ck, allocator, record, graph.documentColorSpace, post)
    record.renderer.tiledScene.invalidateStructure()
    record.renderer.invalidateAllPictures()
    record.previews.rebind(record.renderer, graph)
    record.dirty = true
    if (record.latestRender && graph.getNode(record.latestRender.state.currentPageId)) {
      scheduleRedraw(record)
    }
  }
}

/** Permanently disposes a surface record, detaching its context-loss listeners and GPU resources. */
export function disposeWorkerSurfaceRecord(
  record: WorkerSurfaceRecord,
  unmount: (record: WorkerSurfaceRecord) => void
): void {
  record.disposed = true
  record.stopContextListeners?.()
  record.stopContextListeners = null
  unmount(record)
  record.canvas = null
}

/**
 * Allocates a worker Skia surface and configures its `SkiaRenderer` with throw-safe disposal of
 * `allocated.surface` and `allocated.releaseContext()` if setup fails before ownership transfers.
 */
export function allocateMountedSurface(params: {
  ck: CanvasKit
  allocator: WorkerSurfaceAllocator
  record: WorkerSurfaceRecord
  graph: SceneGraph | null
  width: number
  height: number
  dpr: number
  onPreviewReady: () => void
  onEmojiFontNeeded?: () => void
  createImagePreviewDecoder?: () => ImagePreviewDecoder | null
}): { allocated: WorkerAllocatedSurface; renderer: SkiaRenderer } | null {
  const { ck, allocator, record, graph, width, height, dpr } = params
  const bitmap = bitmapDimensions(width, height, dpr)
  let allocated: WorkerAllocatedSurface | null = null
  let renderer: SkiaRenderer | null = null
  try {
    allocated = allocator.create(ck, {
      canvas: record.canvas,
      width: bitmap.width,
      height: bitmap.height,
      documentColorSpace: record.documentColorSpace,
      wideGamutDisplay: record.wideGamutDisplay
    })
    if (!allocated) return null
    renderer = new SkiaRenderer(ck, allocated.surface, allocated.glContext)
    installWorkerImagePreviewDecoder(
      renderer,
      params.onPreviewReady,
      params.createImagePreviewDecoder
    )
    renderer.presentationColorSpace = allocated.presentation
    renderer.tracksSceneSettlement = true
    renderer.onEmojiFontNeeded = params.onEmojiFontNeeded
    applyPlaceholders(renderer, record.placeholders)
    if (record.memory) renderer.tiledScene.setMemory(record.memory)
    if (record.profilerVisible) renderer.profiler.setVisible(true)
    if (graph) record.previews.rebind(renderer, graph)
    record.allocated = allocated
    record.renderer = renderer
    return { allocated, renderer }
  } catch (error) {
    if (renderer && !renderer.isDestroyed()) {
      record.previews.clear(renderer)
      renderer.destroy()
    } else {
      allocated?.surface.dispose()
    }
    allocated?.releaseContext()
    throw error
  }
}

/** Coordinates unmounting any prior renderer, allocating a surface, loading fonts, and posting readiness or errors. */
export async function mountWorkerSurface(params: {
  ck: CanvasKit | null
  allocator: WorkerSurfaceAllocator
  record: WorkerSurfaceRecord
  requestId: number | null
  width: number
  height: number
  dpr: number
  graph: SceneGraph | null
  isRuntimeDisposed: () => boolean
  unmount: (record: WorkerSurfaceRecord) => void
  scheduleRedraw: (record: WorkerSurfaceRecord) => void
  post: (event: WorkerEvent) => void
  onEmojiFontNeeded: () => void
  createImagePreviewDecoder?: () => ImagePreviewDecoder | null
}): Promise<void> {
  const { ck, allocator, record, requestId, width, height, dpr, post, scheduleRedraw } = params
  params.unmount(record)
  record.width = width
  record.height = height
  record.dpr = dpr
  const generation = record.generation
  record.pendingMountRequestId = requestId
  if (!ck) {
    postMountError(
      post,
      record,
      requestId,
      'CanvasKit is not bootstrapped inside the render worker'
    )
    return
  }
  const wake = () => {
    record.dirty = true
    scheduleRedraw(record)
  }
  let mounted: ReturnType<typeof allocateMountedSurface>
  try {
    mounted = allocateMountedSurface({
      ck,
      allocator,
      record,
      graph: params.graph,
      width,
      height,
      dpr,
      onPreviewReady: wake,
      onEmojiFontNeeded: params.onEmojiFontNeeded,
      createImagePreviewDecoder: params.createImagePreviewDecoder
    })
  } catch (error) {
    if (!params.isRuntimeDisposed() && !record.disposed && record.generation === generation) {
      postMountError(post, record, requestId, errorMessage(error))
    }
    return
  }
  if (!mounted) {
    postMountError(post, record, requestId, 'WebGL2 surface is unavailable in the render worker')
    return
  }
  try {
    await mounted.renderer.loadFonts(wake)
  } catch (error) {
    if (record.generation === generation) params.unmount(record)
    if (!params.isRuntimeDisposed() && !record.disposed && record.generation === generation + 1) {
      postMountError(post, record, requestId, errorMessage(error))
    }
    return
  }
  if (params.isRuntimeDisposed() || record.disposed || record.generation !== generation) return
  postMountReady(post, record, requestId, mounted.allocated.presentation)
  if (record.latestRender) wake()
}
