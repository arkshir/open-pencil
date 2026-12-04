import type { SceneGraph } from '@open-pencil/scene-graph'
import { randomHex } from '@open-pencil/std/random'

import { releaseFigArchive } from '#core/kiwi/fig/session/archive/access'
import { archiveChanges, trackArchiveChanges } from '#core/kiwi/fig/session/archive/changes'
import {
  isReaderPagePending,
  markReaderComplete,
  populateFigPage,
  registerReaderWorkerStop,
  releaseReaderRecovery,
  updateReaderRecovery
} from '#core/kiwi/fig/session/document-state'
import type {
  FigSessionLoadRequest,
  FigSessionRequest,
  FigSessionResponse
} from '#core/kiwi/fig/session/protocol'

import { beginFigPopulation, type FigPopulation, type FigPopulationRebase } from './delta'
import { trackFigGraphEdits } from './edits'

/** The responses this client acts on, taken from the session protocol itself. */
type WorkerResult = Extract<
  FigSessionResponse,
  { type: 'population-result' | 'population-chunk' | 'population-error' | 'population-progress' }
>

/**
 * Above this layer count, keeping a duplicate SceneGraph + decoded reader session in the worker
 * pushes a single WebKit WebContent process toward its 8 GB memory limit; retiring the session
 * lets any remaining pages resume directly onto the main-thread graph.
 */
const MAX_FIG_POPULATION_WORKER_NODES = 100_000
/**
 * How long a page load may go without reporting progress before the worker counts as stuck. A
 * large page legitimately takes longer than this; it reports progress as it goes.
 */
const FIG_POPULATION_WORKER_STALL_MS = 30_000
const populationWorkers = new WeakMap<SceneGraph, FigPopulationWorker>()
/**
 * Stops the shared archive worker when `stopFigReaderWorker` runs after page loading has already
 * been retired off the worker (so `populationWorkers` no longer holds the handle, while the
 * worker still serves archive patches and streams).
 */
const sharedWorkerStops = new WeakMap<SceneGraph, () => void>()
interface OriginalArchiveRequest {
  request: () => Promise<Uint8Array>
  valid: boolean
  unbind: () => void
}
const originalArchiveRequests = new WeakMap<SceneGraph, OriginalArchiveRequest>()

export interface FigPopulationWorkerTelemetry {
  event: 'registered' | 'populate' | 'fallback' | 'stale' | 'terminated'
  reason?: 'oversized' | 'graph-mutation' | 'worker-error'
  durationMs?: number
  applyMs?: number
  created?: number
  updated?: number
  deleted?: number
}

function emitTelemetry(detail: FigPopulationWorkerTelemetry): void {
  if (typeof globalThis.dispatchEvent !== 'function') return
  globalThis.dispatchEvent(new CustomEvent('openpencil:fig-population-worker', { detail }))
}

/** The parts of a worker and of its port this client uses. */
type PopulationWorkerHandle = Pick<Worker, 'postMessage' | 'terminate' | 'onerror' | 'onmessage'>
type PopulationWorkerPort = Pick<MessagePort, 'postMessage' | 'start' | 'close' | 'onmessage'>

export function registerFigPopulationWorker(
  graph: SceneGraph,
  worker: PopulationWorkerHandle,
  port?: PopulationWorkerPort,
  stopWorker?: () => void,
  options?: { retired?: boolean }
): void {
  let stoppedShared = false
  const stopSharedWorker = stopWorker
    ? () => {
        if (stoppedShared) return
        stoppedShared = true
        sharedWorkerStops.delete(graph)
        stopWorker()
      }
    : undefined
  if (stopSharedWorker) sharedWorkerStops.set(graph, stopSharedWorker)
  const oversized = !options?.retired && graph.nodes.size > MAX_FIG_POPULATION_WORKER_NODES
  if (options?.retired || oversized) {
    if (oversized) emitTelemetry({ event: 'fallback', reason: 'oversized' })
    if (!port) {
      worker.terminate()
      return
    }
    populationWorkers.set(
      graph,
      createRetiredWorker(worker, port, stopSharedWorker, { notifyWorker: oversized })
    )
  } else {
    populationWorkers.set(
      graph,
      createPopulationWorkerClient(graph, worker, port, stopSharedWorker)
    )
    emitTelemetry({ event: 'registered' })
  }
  registerReaderWorkerStop(graph, () => retireFigPopulationWorker(graph))
}

export function canUseFigPopulationWorker(graph: SceneGraph): boolean {
  return populationWorkers.has(graph)
}

export function registerOriginalArchiveRequest(
  graph: SceneGraph,
  request: () => Promise<Uint8Array>
): void {
  const entry: OriginalArchiveRequest = { request, valid: true, unbind: () => undefined }
  // Layout and the layers a page loads from this archive leave it describing the document.
  const invalidate = () => {
    if (!graph.isApplyingLayout && !graph.isApplyingImportedState) entry.valid = false
  }
  entry.unbind = graph.onNodeEvents({
    created: invalidate,
    updated: invalidate,
    deleted: invalidate,
    reparented: invalidate,
    reordered: invalidate
  })
  originalArchiveRequests.set(graph, entry)
  trackArchiveChanges(graph)
}

/** Variables and document settings change without layer events. */
function divergedOutsideLayers(graph: SceneGraph): boolean {
  const changes = archiveChanges(graph)
  return (
    !!changes &&
    (changes.changedVariables.size > 0 || changes.collectionsChanged || changes.documentChanged)
  )
}

export async function requestOriginalArchive(graph: SceneGraph): Promise<Uint8Array | null> {
  const entry = originalArchiveRequests.get(graph)
  if (!entry?.valid || divergedOutsideLayers(graph)) return null
  const archive = await entry.request()
  return originalArchiveRequests.get(graph)?.valid === true &&
    originalArchiveRequests.get(graph) === entry
    ? archive
    : null
}

/**
 * Retires only the worker's page-loading session when the main thread opens a local reader session
 * (for example after hitting the node limit or during a component save), leaving the worker alive
 * to continue serving archive patches and streams off the main thread.
 */
export function retireFigPopulationWorker(graph: SceneGraph): void {
  populationWorkers.get(graph)?.terminate()
  populationWorkers.delete(graph)
}

/**
 * Stops the reader worker a document opened with, as an abandoned page load does: the document
 * then loads its pages and writes its archive on this thread, from the copy it keeps. A reload
 * calls this before reading the file again, since a large document does not fit in a page twice.
 */
export function stopFigReaderWorker(graph: SceneGraph): void {
  populationWorkers.get(graph)?.stop()
  populationWorkers.delete(graph)
  sharedWorkerStops.get(graph)?.()
  sharedWorkerStops.delete(graph)
}

export function releaseFigPopulationWorker(graph: SceneGraph): void {
  releaseReaderRecovery(graph)
  populationWorkers.get(graph)?.terminate()
  populationWorkers.delete(graph)
  sharedWorkerStops.delete(graph)
  originalArchiveRequests.get(graph)?.unbind()
  originalArchiveRequests.delete(graph)
  releaseFigArchive(graph)
}

export interface FigPopulationWorker {
  populate: (pageId: string, signal?: AbortSignal) => Promise<boolean | null>
  /**
   * Builds components no page brought, such as variants of a set no instance uses, in the
   * worker: false when one needs a layer the user deleted, null when the worker cannot.
   */
  loadComponents: (componentIds: readonly string[], signal?: AbortSignal) => Promise<boolean | null>
  /**
   * Stop loading pages through the worker. The worker itself keeps serving the document's
   * archive until the document closes, which releases it with the archive.
   */
  terminate: () => void
  /** Stop the worker itself: the archive carries on from this thread's copy. */
  stop: () => void
}

function disposeOwnedWorker(worker: PopulationWorkerHandle, port?: PopulationWorkerPort): void {
  port?.postMessage({ type: 'dispose' })
  port?.close()
  worker.terminate()
}

/** A worker with no retained reader session; one nothing else holds is disposed with it. */
function createRetiredWorker(
  worker: PopulationWorkerHandle,
  port: PopulationWorkerPort,
  stopWorker: (() => void) | undefined,
  options: { notifyWorker: boolean }
): FigPopulationWorker {
  const sharedWorker = !!stopWorker
  if (sharedWorker && options.notifyWorker) port.postMessage({ type: 'retire' })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    emitTelemetry({ event: 'terminated' })
    if (stopWorker) stopWorker()
    else disposeOwnedWorker(worker, port)
  }
  return {
    populate: () => Promise.resolve(null),
    loadComponents: () => Promise.resolve(null),
    // A worker that also serves the archive stops through the archive, which carries on without it.
    stop: close,
    terminate: () => {
      if (!sharedWorker) close()
    }
  }
}

export function createFigPopulationWorker(graph: SceneGraph): FigPopulationWorker | null {
  if (!canUseFigPopulationWorker(graph)) return null
  return populationWorkers.get(graph) ?? null
}

/**
 * The client owns the worker unless `stopWorker` is given: a document whose archive the worker
 * also holds passes the archive's, so that retiring page loading leaves the worker serving it
 * and stopping the worker lets the archive carry on without it.
 */
export function createPopulationWorkerClient(
  graph: SceneGraph,
  worker: PopulationWorkerHandle,
  port?: PopulationWorkerPort,
  stopWorker?: () => void
): FigPopulationWorker {
  const sharedWorker = !!stopWorker
  const pending = new Map<
    string,
    {
      resolve: (value: boolean | null) => void
      abort?: () => void
      revision: number
      startedAt: number
      timeout: ReturnType<typeof setTimeout>
      /** The page's new layers applied so far, as their pieces arrived. */
      population: FigPopulation
    }
  >()
  /** active: loads pages; retired: session dropped, archive still holds worker; closed: handle done. */
  let phase: 'active' | 'retired' | 'closed' = 'active'
  let completed = false
  /** Answer every load in flight with null, so its page loads on the main thread instead. */
  const settlePending = () => {
    for (const request of pending.values()) {
      clearTimeout(request.timeout)
      request.abort?.()
      // The page loads again on the main thread, from the start.
      applyLoaded(() => request.population.rollback())
      request.resolve(null)
    }
    pending.clear()
  }
  const post = (message: FigSessionRequest) => {
    if (port) port.postMessage(message)
    else worker.postMessage(message, [])
  }
  // Edits reach the worker's copy of the graph, so pages keep loading there once it is edited.
  const edits = trackFigGraphEdits(graph, (batch) => {
    if (phase !== 'active') return
    post({ type: 'edits', edits: batch })
    forgetSettledEdits(batch.revision)
  })
  /** Batches up to the oldest load in flight, or all of them with none, are not needed. */
  const forgetSettledEdits = (newest: number) => {
    let oldest = newest
    for (const request of pending.values()) oldest = Math.min(oldest, request.revision)
    edits.forget(oldest)
  }
  /**
   * Applies what a page load brings, or takes back: it is the worker's own, so it is not sent
   * back, and it arrives from outside any edit open now, such as a script's awaiting tool call,
   * so no undo step takes it in.
   */
  const applyLoaded = <T>(apply: () => T): T => graph.runOutsideEdits(() => edits.ignoring(apply))
  const unregister = () => {
    if (populationWorkers.get(graph) === handle) populationWorkers.delete(graph)
  }
  const stopSession = () => {
    completed = false
    settlePending()
    edits.stop()
    edits.forget(Number.POSITIVE_INFINITY)
  }
  const retireSession = (nextPhase: 'retired' | 'closed') => {
    if (phase !== 'active') return
    phase = sharedWorker ? nextPhase : 'closed'
    stopSession()
    if (sharedWorker) {
      port?.postMessage({ type: 'retire' })
      if (nextPhase === 'closed') unregister()
      return
    }
    disposeOwnedWorker(worker, port)
    unregister()
  }
  const closeWorker = () => {
    if (phase === 'closed') return
    phase = 'closed'
    stopSession()
    if (stopWorker) stopWorker()
    else disposeOwnedWorker(worker, port)
    unregister()
  }
  const maybeRetireSession = () => {
    if (phase !== 'active' || pending.size > 0) return
    if (completed) {
      markReaderComplete(graph)
    } else if (graph.nodes.size > MAX_FIG_POPULATION_WORKER_NODES) {
      emitTelemetry({ event: 'fallback', reason: 'oversized' })
    } else return
    retireSession('retired')
  }
  /**
   * Stop loading pages here. A load the worker reports failing only retires its session, so the
   * worker keeps serving the archive; a stuck or crashed worker is stopped.
   */
  const fail = (options: { stop?: boolean } = {}) => {
    if (phase !== 'active') return
    emitTelemetry({ event: 'fallback', reason: 'worker-error' })
    if (options.stop ?? true) closeWorker()
    else retireSession('closed')
  }
  const watchForStall = () => setTimeout(() => fail(), FIG_POPULATION_WORKER_STALL_MS)
  const receive = (result: WorkerResult) => {
    if (phase !== 'active') return
    if (result.type === 'population-error') return fail({ stop: false })
    if (result.type === 'population-chunk') {
      const request = pending.get(result.requestId)
      if (!request) return
      clearTimeout(request.timeout)
      request.timeout = watchForStall()
      try {
        applyLoaded(() => request.population.add(result.created))
      } catch {
        fail()
      }
      return
    }
    if (result.type === 'population-progress') {
      const request = pending.get(result.requestId)
      if (!request) return
      clearTimeout(request.timeout)
      request.timeout = watchForStall()
      return
    }
    const request = pending.get(result.requestId)
    if (!request) return
    if (result.baseRevision !== request.revision) {
      emitTelemetry({ event: 'stale', reason: 'graph-mutation' })
      // Once a load rolls back, the worker's session has diverged from this graph; retire it and
      // roll back any remaining in-flight loads so no diverged checkpoint overwrites recovery state.
      retireSession('retired')
      return
    }
    clearTimeout(request.timeout)
    request.abort?.()
    const applyStartedAt = performance.now()
    let rebase: FigPopulationRebase
    try {
      // Edits not sent yet are among those the worker did not see. The load stays pending until
      // they are read, so sending them keeps the batches it needs.
      edits.flush()
      const edited = edits.changedSince(request.revision)
      pending.delete(result.requestId)
      rebase = applyLoaded(() => {
        request.population.add(result.delta.created.map(([, node]) => node))
        return request.population.finish(result.delta, edited)
      })
      if (result.checkpoint) updateReaderRecovery(graph, result.checkpoint)
      if (result.complete) completed = true
    } catch {
      pending.delete(result.requestId)
      applyLoaded(() => request.population.rollback())
      fail()
      return request.resolve(null)
    }
    forgetSettledEdits(edits.revision)
    // The worker built what it sent without the edits made meanwhile; it takes this thread's
    // state where they met, and the instances it built from components edited since.
    edits.send(rebase.diverged)
    graph.runOutsideEdits(() => {
      for (const id of rebase.staleInstances) graph.syncInstance(id)
    })
    request.resolve(result.populated)
    emitTelemetry({
      event: 'populate',
      durationMs: performance.now() - request.startedAt,
      applyMs: performance.now() - applyStartedAt,
      created: request.population.created,
      updated: result.delta.updated.length,
      deleted: result.delta.deleted.length
    })
    maybeRetireSession()
  }
  if (port) {
    port.onmessage = (event: MessageEvent<WorkerResult>) => receive(event.data)
    port.start()
  } else {
    worker.onmessage = (event: MessageEvent<WorkerResult>) => receive(event.data)
  }
  worker.onerror = () => fail()
  /** Sends a load whose layers come back as a page's do, and applies them as they arrive. */
  function load(
    request: (requestId: string, baseRevision: number) => FigSessionLoadRequest,
    signal?: AbortSignal
  ): Promise<boolean | null> {
    signal?.throwIfAborted()
    if (phase !== 'active') return Promise.resolve(null)
    const requestId = randomHex()
    // Sent first, so the worker loads into a graph with every edit made so far.
    const baseRevision = edits.revision
    return new Promise((resolve, reject) => {
      const abort = () => {
        const request = pending.get(requestId)
        if (!request) return
        // The worker loads into its copy all the same. Its layers still apply here when they
        // arrive, so both graphs stay alike and later loads keep going there.
        request.resolve = () => undefined
        reject(new DOMException('Aborted', 'AbortError'))
      }
      signal?.addEventListener('abort', abort, { once: true })
      pending.set(requestId, {
        resolve,
        abort: () => signal?.removeEventListener('abort', abort),
        revision: baseRevision,
        startedAt: performance.now(),
        timeout: watchForStall(),
        population: beginFigPopulation(graph)
      })
      post(request(requestId, baseRevision))
    })
  }
  const handle: FigPopulationWorker = {
    populate: (pageId, signal) =>
      load(
        (requestId, baseRevision) => ({ type: 'populate', requestId, baseRevision, pageId }),
        signal
      ),
    loadComponents: (componentIds, signal) =>
      load(
        (requestId, baseRevision) => ({
          type: 'load-components',
          requestId,
          baseRevision,
          componentIds: [...componentIds]
        }),
        signal
      ),
    stop() {
      if (phase === 'closed') return
      emitTelemetry({ event: 'terminated' })
      closeWorker()
    },
    terminate() {
      if (phase !== 'active') return
      emitTelemetry({ event: 'terminated' })
      retireSession('closed')
    }
  }
  return handle
}

/** Hydrate a pending page, preferring the population worker when active so decoding stays off-thread. */
export async function populatePendingFigPage(
  graph: SceneGraph,
  pageId: string
): Promise<boolean> {
  if (!isReaderPagePending(graph, pageId)) return false
  const populated = await createFigPopulationWorker(graph)?.populate(pageId)
  if (populated !== null && populated !== undefined) return populated
  return populateFigPage(graph, pageId)
}
