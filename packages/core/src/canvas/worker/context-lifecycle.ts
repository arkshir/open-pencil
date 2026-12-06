import type { CanvasKit } from '@open-pencil/canvaskit'
import type { ColorProfile } from '@open-pencil/scene-graph'

import type { WorkerSurfaceRecord } from './defaults'
import type { WorkerFontDocumentLike } from './fonts'
import { resizeWorkerSurface } from './presentation'
import type { WorkerCommand, WorkerEvent } from './protocol'
import type { WorkerSurfaceAllocator } from './surface-allocator'

type WebGLCanvas = Parameters<CanvasKit['GetWebGLContext']>[0]
type WebGLContextAttributes = Parameters<CanvasKit['GetWebGLContext']>[1]
type WebGLHandle = ReturnType<CanvasKit['GetWebGLContext']>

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

/** Posts `surface-ready` for explicit mount requests, or `surface-presentation` after context restore. */
export function postMountReady(
  post: (event: WorkerEvent) => void,
  record: WorkerSurfaceRecord,
  requestId: number | null,
  presentation: ColorProfile
): void {
  record.contextLost = false
  record.pendingMountRequestId = null
  const { surfaceId } = record
  post(
    requestId !== null
      ? { type: 'surface-ready', requestId, surfaceId, presentation }
      : { type: 'surface-presentation', surfaceId, presentation }
  )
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
    record.width = command.width
    record.height = command.height
    record.dpr = command.dpr
    if (command.documentColorSpace) record.documentColorSpace = command.documentColorSpace
    if (command.wideGamutDisplay !== undefined) record.wideGamutDisplay = command.wideGamutDisplay
    if (record.latestRender) {
      record.latestRender = {
        ...record.latestRender,
        state: {
          ...record.latestRender.state,
          viewportWidth: command.width,
          viewportHeight: command.height,
          dpr: command.dpr
        }
      }
    }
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
