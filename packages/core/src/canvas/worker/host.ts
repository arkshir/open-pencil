import type { ColorProfile, SceneGraph } from '@open-pencil/scene-graph'
import { createDeferred, type Deferred } from '@open-pencil/std/async'
import { toError } from '@open-pencil/std/errors'
import { DEADLINE_MS, withDeadline } from '@open-pencil/std/timing'

import { locateCanvasKitFile } from '#core/canvaskit'
import { fontManager, type FontManager } from '#core/text/font/manager'

import { currentTimeOrigin } from './defaults'
import { buildSetDocumentCommand, subscribeHostFontReplication } from './fonts'
import { buildSetLiveImageTransfer, closeWorkerLiveImageFrame } from './live-images'
import {
  createDefaultCanvasWorker,
  parseWorkerEvent,
  type CanvasWorkerEndpoint,
  type CanvasWorkerFactory,
  type WorkerCommand,
  type WorkerEvent,
  type WorkerFrameAck,
  type WorkerLiveImageFrame,
  type WorkerPlaceholders,
  type WorkerRenderState,
  type WorkerRuntimeAssets,
  type WorkerTileMemory
} from './protocol'
import { captureWorkerGraphSnapshot } from './snapshot'

/** Options for {@link createCanvasWorkerHost}. */
export interface CanvasWorkerHostOptions {
  workerFactory?: CanvasWorkerFactory
  assets?: WorkerRuntimeAssets
  fonts?: FontManager
  baseURL?: string
  bootstrapTimeoutMs?: number
  surfaceTimeoutMs?: number
  getTimeOrigin?: () => number
}

/** Per-surface event callbacks subscribed on a {@link CanvasWorkerHost}. */
export interface WorkerSurfaceEventHandlers {
  onFrameAck?: (ack: WorkerFrameAck) => void
  onPresentation?: (presentation: ColorProfile | null) => void
  onLiveImageFallback?: (hash: string) => void
  onError?: (error: Error) => void
}

/** Parameters for attaching an `OffscreenCanvas` (or headless `null` target) to the worker. `width` and `height` are CSS pixels; the worker sizes the bitmap to `Math.max(1, Math.round(extent * dpr))`. */
export interface WorkerAttachSurfaceParams {
  surfaceId: string
  documentId: string
  canvas: OffscreenCanvas | null
  width: number
  height: number
  dpr: number
  documentColorSpace: ColorProfile
  wideGamutDisplay: boolean
  placeholders?: WorkerPlaceholders
  memory?: WorkerTileMemory
  signal?: AbortSignal
}

/** Parameters for restoring a retained surface after `releaseSurface`. `width` and `height` are CSS pixels. */
export interface WorkerRestoreSurfaceParams {
  surfaceId: string
  width: number
  height: number
  dpr: number
  documentColorSpace: ColorProfile
  wideGamutDisplay: boolean
  placeholders?: WorkerPlaceholders
  memory?: WorkerTileMemory
  signal?: AbortSignal
}

/** Parameters for resizing an active worker surface. `width` and `height` are CSS pixels. */
export interface WorkerResizeSurfaceParams {
  surfaceId: string
  width: number
  height: number
  dpr: number
  documentColorSpace?: ColorProfile
  wideGamutDisplay?: boolean
}

/** Parameters for posting a frame render state to a worker surface. */
export interface WorkerRenderParams {
  surfaceId: string
  documentRevision: number
  frameSequence: number
  state: WorkerRenderState
  suspended?: boolean
}

/** Parameters for posting a serialized transient `SkPicture` preview to a worker surface. */
export interface WorkerSetTransientPreviewParams {
  surfaceId: string
  id: string
  pageId: string
  bytes: Uint8Array
  replaceId?: string
  insertIndex?: number
}

/** Parameters for forwarding or clearing a live shader image frame on a worker surface. */
export interface WorkerSetLiveImageParams {
  surfaceId: string
  hash: string
  nodeIds: readonly string[]
  frame: WorkerLiveImageFrame | null
}

/** Host-side client wrapping one canvas render worker endpoint. */
export interface CanvasWorkerHost {
  bootstrap(signal?: AbortSignal): Promise<{ workerTimeOrigin: number }>
  getTimeOriginOffsetMs(): number | undefined
  syncDocument(documentId: string, graph: SceneGraph, documentRevision: number): void
  updateBlockedNodes(
    documentId: string,
    documentRevision: number,
    block: readonly string[],
    unblock: readonly string[]
  ): void
  disposeDocument(documentId: string): void
  attachSurface(params: WorkerAttachSurfaceParams): Promise<{ presentation: ColorProfile }>
  restoreSurface(params: WorkerRestoreSurfaceParams): Promise<{ presentation: ColorProfile }>
  resizeSurface(params: WorkerResizeSurfaceParams): void
  releaseSurface(surfaceId: string): void
  detachSurface(surfaceId: string): void
  render(params: WorkerRenderParams): void
  setSuspended(surfaceId: string, suspended: boolean): void
  setTileMemory(surfaceId: string, memory: WorkerTileMemory): void
  setPlaceholders(surfaceId: string, placeholders: WorkerPlaceholders): void
  setProfilerVisible(surfaceId: string, visible: boolean): void
  setTransientPreview(params: WorkerSetTransientPreviewParams): void
  deleteTransientPreview(surfaceId: string, id: string): void
  clearTransientPreviews(surfaceId: string): void
  setLiveImage(params: WorkerSetLiveImageParams): boolean
  onSurfaceEvent(surfaceId: string, handlers: WorkerSurfaceEventHandlers): () => void
  onWorkerError(listener: (error: Error) => void): () => void
  dispose(): void
}

function resolveDefaultAssets(fonts: FontManager, baseURL?: string): WorkerRuntimeAssets {
  return {
    canvasKitURL: locateCanvasKitFile('canvaskit.wasm', baseURL),
    bundledFontURLs: fonts.bundledFontURLs(baseURL)
  }
}

function eventToError(event: ErrorEvent, fallback: string): Error {
  return new Error(event.message || fallback)
}

/** Creates a framework-neutral host client that speaks the validated canvas worker protocol. */
export function createCanvasWorkerHost(options: CanvasWorkerHostOptions = {}): CanvasWorkerHost {
  const workerFactory: CanvasWorkerFactory = options.workerFactory ?? createDefaultCanvasWorker
  const fonts = options.fonts ?? fontManager
  const bootstrapTimeoutMs = options.bootstrapTimeoutMs ?? DEADLINE_MS.request
  const surfaceTimeoutMs = options.surfaceTimeoutMs ?? DEADLINE_MS.request
  const getTimeOrigin = options.getTimeOrigin ?? currentTimeOrigin

  let endpoint: CanvasWorkerEndpoint | null = null
  let stopFontReplication: (() => void) | null = null
  let nextRequestId = 1
  let timeOriginOffsetMs: number | undefined
  let disposed = false

  interface PendingBootstrap {
    deferred: Deferred<{ workerTimeOrigin: number }>
    command: Extract<WorkerCommand, { type: 'bootstrap' }>
  }

  const bootstrapRequests = new Map<number, PendingBootstrap>()
  const surfaceRequests = new Map<number, Deferred<{ presentation: ColorProfile }>>()
  const surfaceListeners = new Map<string, Set<WorkerSurfaceEventHandlers>>()
  const errorListeners = new Set<(error: Error) => void>()

  function rejectAllPending(error: Error): void {
    for (const pending of bootstrapRequests.values()) pending.deferred.reject(error)
    bootstrapRequests.clear()
    for (const pending of surfaceRequests.values()) pending.reject(error)
    surfaceRequests.clear()
  }

  function failEndpoint(error: Error): void {
    rejectAllPending(error)
    for (const listener of errorListeners) listener(error)
  }

  function closeEndpoint(): void {
    stopFontReplication?.()
    stopFontReplication = null
    if (!endpoint) return
    const active = endpoint
    endpoint = null
    active.onmessage = null
    active.onmessageerror = null
    active.onerror = null
    active.close?.()
    active.terminate?.()
  }

  function resolveRequest<T>(map: Map<number, Deferred<T>>, requestId: number, value: T): void {
    const pending = map.get(requestId)
    if (!pending) return
    map.delete(requestId)
    pending.resolve(value)
  }

  function rejectRequest<T>(map: Map<number, Deferred<T>>, requestId: number, error: string): void {
    const pending = map.get(requestId)
    if (!pending) return
    map.delete(requestId)
    pending.reject(new Error(error))
  }

  function notifySurface(
    surfaceId: string,
    notify: (handler: WorkerSurfaceEventHandlers) => void
  ): void {
    const listeners = surfaceListeners.get(surfaceId)
    if (!listeners) return
    for (const handler of listeners) notify(handler)
  }

  function resendPendingBootstraps(): void {
    const active = endpoint
    if (disposed || !active) return
    for (const pending of bootstrapRequests.values()) active.postMessage(pending.command)
  }

  function settleBootstrap(
    requestId: number,
    outcome: { value: { workerTimeOrigin: number } } | { error: string }
  ): void {
    const pending = bootstrapRequests.get(requestId)
    if (!pending) return
    bootstrapRequests.delete(requestId)
    if ('error' in outcome) {
      pending.deferred.reject(new Error(outcome.error))
      return
    }
    timeOriginOffsetMs = pending.command.mainTimeOrigin - outcome.value.workerTimeOrigin
    if (!disposed && endpoint && !stopFontReplication) {
      stopFontReplication = subscribeHostFontReplication(fonts, postCommand)
    }
    pending.deferred.resolve(outcome.value)
  }

  function dispatchEvent(event: WorkerEvent): void {
    switch (event.type) {
      case 'worker-ready':
        resendPendingBootstraps()
        return
      case 'bootstrap-ready':
        settleBootstrap(event.requestId, { value: { workerTimeOrigin: event.workerTimeOrigin } })
        return
      case 'bootstrap-error':
        settleBootstrap(event.requestId, { error: event.error })
        return
      case 'surface-ready':
        resolveRequest(surfaceRequests, event.requestId, { presentation: event.presentation })
        return
      case 'surface-error':
        rejectRequest(surfaceRequests, event.requestId, event.error)
        return
      case 'surface-presentation':
        notifySurface(event.surfaceId, (handler) => handler.onPresentation?.(event.presentation))
        return
      case 'frame-ack':
        notifySurface(event.surfaceId, (handler) => handler.onFrameAck?.(event))
        return
      case 'live-image-fallback':
        notifySurface(event.surfaceId, (handler) => handler.onLiveImageFallback?.(event.hash))
        return
      case 'worker-error': {
        const error = new Error(event.error)
        if (event.surfaceId) {
          notifySurface(event.surfaceId, (handler) => handler.onError?.(error))
          return
        }
        for (const listener of errorListeners) listener(error)
      }
    }
  }

  function ensureEndpoint(): CanvasWorkerEndpoint {
    if (disposed) throw new Error('Canvas worker host is disposed')
    if (endpoint) return endpoint
    const created = workerFactory()
    created.onmessage = (event: MessageEvent<unknown>) => {
      if (disposed) return
      const parsed = parseWorkerEvent(event.data)
      if (!parsed) {
        const error = new Error('Invalid message received from canvas render worker')
        for (const listener of errorListeners) listener(error)
        return
      }
      dispatchEvent(parsed)
    }
    created.onmessageerror = () => {
      if (disposed) return
      failEndpoint(new Error('Canvas render worker message deserialization failed'))
    }
    created.onerror = (event: ErrorEvent) => {
      if (disposed) return
      failEndpoint(eventToError(event, 'Canvas render worker crashed'))
    }
    created.start?.()
    endpoint = created
    return created
  }

  function postCommand(command: WorkerCommand, transfer: Transferable[] = []): void {
    const active = endpoint
    if (disposed || !active) return
    if (transfer.length > 0) active.postMessage(command, transfer)
    else active.postMessage(command)
  }

  async function bootstrap(signal?: AbortSignal): Promise<{ workerTimeOrigin: number }> {
    const active = ensureEndpoint()
    const requestId = nextRequestId++
    const deferred = createDeferred<{ workerTimeOrigin: number }>()
    const assets = options.assets ?? resolveDefaultAssets(fonts, options.baseURL)
    const command: Extract<WorkerCommand, { type: 'bootstrap' }> = {
      type: 'bootstrap',
      requestId,
      assets,
      mainTimeOrigin: getTimeOrigin()
    }
    bootstrapRequests.set(requestId, { deferred, command })
    try {
      active.postMessage(command)
      return await withDeadline(bootstrapTimeoutMs, () => deferred.promise, signal)
    } catch (error) {
      bootstrapRequests.delete(requestId)
      closeEndpoint()
      throw toError(error)
    }
  }

  function awaitSurfaceRequest(
    command: WorkerCommand,
    requestId: number,
    transfer: Transferable[],
    signal?: AbortSignal
  ): Promise<{ presentation: ColorProfile }> {
    const active = ensureEndpoint()
    const deferred = createDeferred<{ presentation: ColorProfile }>()
    surfaceRequests.set(requestId, deferred)
    try {
      if (transfer.length > 0) active.postMessage(command, transfer)
      else active.postMessage(command)
    } catch (error) {
      surfaceRequests.delete(requestId)
      return Promise.reject(toError(error))
    }
    return withDeadline(surfaceTimeoutMs, () => deferred.promise, signal).catch(
      (error: unknown) => {
        surfaceRequests.delete(requestId)
        throw toError(error)
      }
    )
  }

  function syncDocument(documentId: string, graph: SceneGraph, documentRevision: number): void {
    const { snapshot, transfer } = captureWorkerGraphSnapshot(graph)
    postCommand(
      buildSetDocumentCommand(fonts, documentId, graph, documentRevision, snapshot),
      transfer
    )
  }

  function updateBlockedNodes(
    documentId: string,
    documentRevision: number,
    block: readonly string[],
    unblock: readonly string[]
  ): void {
    postCommand({
      type: 'update-blocked-nodes',
      documentId,
      documentRevision,
      block: [...block],
      unblock: [...unblock]
    })
  }

  function disposeDocument(documentId: string): void {
    postCommand({ type: 'dispose-document', documentId })
  }

  function attachSurface(
    params: WorkerAttachSurfaceParams
  ): Promise<{ presentation: ColorProfile }> {
    const requestId = nextRequestId++
    const transfer: Transferable[] = params.canvas ? [params.canvas] : []
    return awaitSurfaceRequest(
      {
        type: 'attach-surface',
        requestId,
        surfaceId: params.surfaceId,
        documentId: params.documentId,
        canvas: params.canvas,
        width: params.width,
        height: params.height,
        dpr: params.dpr,
        documentColorSpace: params.documentColorSpace,
        wideGamutDisplay: params.wideGamutDisplay,
        placeholders: params.placeholders,
        memory: params.memory
      },
      requestId,
      transfer,
      params.signal
    )
  }

  function restoreSurface(
    params: WorkerRestoreSurfaceParams
  ): Promise<{ presentation: ColorProfile }> {
    const requestId = nextRequestId++
    return awaitSurfaceRequest(
      {
        type: 'restore-surface',
        requestId,
        surfaceId: params.surfaceId,
        width: params.width,
        height: params.height,
        dpr: params.dpr,
        documentColorSpace: params.documentColorSpace,
        wideGamutDisplay: params.wideGamutDisplay,
        placeholders: params.placeholders,
        memory: params.memory
      },
      requestId,
      [],
      params.signal
    )
  }

  function resizeSurface(params: WorkerResizeSurfaceParams): void {
    postCommand({
      type: 'resize-surface',
      surfaceId: params.surfaceId,
      width: params.width,
      height: params.height,
      dpr: params.dpr,
      documentColorSpace: params.documentColorSpace,
      wideGamutDisplay: params.wideGamutDisplay
    })
  }

  function releaseSurface(surfaceId: string): void {
    postCommand({ type: 'release-surface', surfaceId })
  }

  function detachSurface(surfaceId: string): void {
    surfaceListeners.delete(surfaceId)
    postCommand({ type: 'detach-surface', surfaceId })
  }

  function render(params: WorkerRenderParams): void {
    postCommand({
      type: 'render',
      surfaceId: params.surfaceId,
      documentRevision: params.documentRevision,
      frameSequence: params.frameSequence,
      state: params.state,
      suspended: params.suspended
    })
  }

  function setSuspended(surfaceId: string, suspended: boolean): void {
    postCommand({ type: 'set-suspended', surfaceId, suspended })
  }

  function setTileMemory(surfaceId: string, memory: WorkerTileMemory): void {
    postCommand({ type: 'set-tile-memory', surfaceId, memory })
  }

  function setPlaceholders(surfaceId: string, placeholders: WorkerPlaceholders): void {
    postCommand({ type: 'set-placeholders', surfaceId, placeholders })
  }

  function setProfilerVisible(surfaceId: string, visible: boolean): void {
    postCommand({ type: 'set-profiler-visible', surfaceId, visible })
  }

  function setTransientPreview(params: WorkerSetTransientPreviewParams): void {
    // Copy into a dedicated ArrayBuffer before transfer so callers/WASM buffers never detach.
    const bytes = params.bytes.slice()
    postCommand(
      {
        type: 'set-transient-preview',
        surfaceId: params.surfaceId,
        id: params.id,
        pageId: params.pageId,
        bytes,
        ...(params.replaceId !== undefined && { replaceId: params.replaceId }),
        ...(params.insertIndex !== undefined && { insertIndex: params.insertIndex })
      },
      [bytes.buffer]
    )
  }

  function deleteTransientPreview(surfaceId: string, id: string): void {
    postCommand({ type: 'delete-transient-preview', surfaceId, id })
  }

  function clearTransientPreviews(surfaceId: string): void {
    postCommand({ type: 'clear-transient-previews', surfaceId })
  }

  function setLiveImage(params: WorkerSetLiveImageParams): boolean {
    const active = endpoint
    if (disposed || !active) {
      closeWorkerLiveImageFrame(params.frame)
      return false
    }
    const { command, transfer } = buildSetLiveImageTransfer(
      params.surfaceId,
      params.hash,
      params.nodeIds,
      params.frame
    )
    try {
      if (transfer.length > 0) active.postMessage(command, transfer)
      else active.postMessage(command)
      return true
    } catch {
      closeWorkerLiveImageFrame(params.frame)
      return false
    }
  }

  function onSurfaceEvent(surfaceId: string, handlers: WorkerSurfaceEventHandlers): () => void {
    let listeners = surfaceListeners.get(surfaceId)
    if (!listeners) {
      listeners = new Set()
      surfaceListeners.set(surfaceId, listeners)
    }
    listeners.add(handlers)
    return () => {
      listeners.delete(handlers)
      if (listeners.size === 0) surfaceListeners.delete(surfaceId)
    }
  }

  function onWorkerError(listener: (error: Error) => void): () => void {
    errorListeners.add(listener)
    return () => {
      errorListeners.delete(listener)
    }
  }

  function dispose(): void {
    if (disposed) return
    if (endpoint) {
      try {
        endpoint.postMessage({ type: 'dispose' } satisfies WorkerCommand)
        // oxlint-disable-next-line @open-pencil/runtime/no-silent-catch -- Best-effort teardown on an endpoint that may already be closed or terminated.
      } catch {}
    }
    disposed = true
    rejectAllPending(new Error('Canvas worker host disposed'))
    surfaceListeners.clear()
    errorListeners.clear()
    closeEndpoint()
  }

  return {
    bootstrap,
    getTimeOriginOffsetMs: () => timeOriginOffsetMs,
    syncDocument,
    updateBlockedNodes,
    disposeDocument,
    attachSurface,
    restoreSurface,
    resizeSurface,
    releaseSurface,
    detachSurface,
    render,
    setSuspended,
    setTileMemory,
    setPlaceholders,
    setProfilerVisible,
    setTransientPreview,
    deleteTransientPreview,
    clearTransientPreviews,
    setLiveImage,
    onSurfaceEvent,
    onWorkerError,
    dispose
  }
}
