import type { SceneGraph } from '@open-pencil/scene-graph'
import { createDeferred } from '@open-pencil/std/async'
import { toError } from '@open-pencil/std/errors'
import { randomHex } from '@open-pencil/std/random'

import type { Editor } from '#core/editor'
import { fontManager } from '#core/text/font/manager'

import { trackWorkerGraphDeltas, type WorkerGraphDeltaTracker } from './deltas'
import { createCanvasWorkerHost, type CanvasWorkerHost, type CanvasWorkerHostOptions } from './host'
import type { WorkerDocumentSync } from './session'

/** Options for {@link createSharedCanvasWorkerPool}. */
export type SharedCanvasWorkerPoolOptions = CanvasWorkerHostOptions

/** Reference-counted lease binding one surface to an `Editor`'s shared worker document mirror. */
export interface SharedWorkerDocumentLease {
  readonly documentId: string
  readonly host: CanvasWorkerHost
  readonly sync: WorkerDocumentSync
  release(): void
}

/**
 * Page-scoped pool multiplexing multiple `Editor` documents and split-pane surfaces over a single
 * shared canvas Render Worker.
 */
export interface SharedCanvasWorkerPool {
  bootstrap(signal?: AbortSignal): Promise<{ workerTimeOrigin: number }>
  acquireDocument(editor: Editor): SharedWorkerDocumentLease
  fail(error: Error): void
  isFailed(): boolean
  getFailure(): Error | null
  onFailure(listener: (error: Error) => void): () => void
  getDocumentRefCount(editor: Editor): number
  getActiveDocumentCount(): number
  dispose(): void
}

interface SharedDocumentSubscriber {
  onRevisionSent: (revision: number) => void
  onDirty?: () => void
}

interface SharedDocumentEntry {
  readonly documentId: string
  readonly host: CanvasWorkerHost
  readonly sync: WorkerDocumentSync
  readonly subscribers: Set<SharedDocumentSubscriber>
  readonly stopListeners: () => void
  refCount: number
  revision: number
  disposed: boolean
}

function abortError(signal: AbortSignal): Error {
  return toError(signal.reason ?? new DOMException('Aborted', 'AbortError'))
}

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) throw abortError(signal)
  const aborted = createDeferred<never>()
  const onAbort = () => aborted.reject(abortError(signal))
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Creates a shared worker pool that keeps one {@link CanvasWorkerHost} across open tabs and split
 * panes, deduplicating `set-document` snapshots across panes viewing the same `Editor` and sending
 * `dispose-document` once the last lease for an `Editor` is released.
 */
export function createSharedCanvasWorkerPool(
  options: SharedCanvasWorkerPoolOptions = {}
): SharedCanvasWorkerPool {
  let host: CanvasWorkerHost | null = null
  let stopHostErrors: (() => void) | null = null
  let bootstrapPromise: Promise<{ workerTimeOrigin: number }> | null = null
  let bootstrappedResult: { workerTimeOrigin: number } | null = null
  let failure: Error | null = null
  let disposed = false

  const documents = new Map<Editor, SharedDocumentEntry>()
  const failureListeners = new Set<(error: Error) => void>()

  function clearDocuments(): void {
    for (const entry of documents.values()) {
      entry.disposed = true
      entry.stopListeners()
      entry.subscribers.clear()
    }
    documents.clear()
  }

  function detachHost(): CanvasWorkerHost | null {
    stopHostErrors?.()
    stopHostErrors = null
    const active = host
    host = null
    bootstrapPromise = null
    bootstrappedResult = null
    return active
  }

  function ensureHost(): CanvasWorkerHost {
    if (disposed) throw new Error('Canvas worker pool is disposed')
    if (failure) throw failure
    if (host) return host
    const created = createCanvasWorkerHost(options)
    host = created
    stopHostErrors = created.onWorkerError((error) => {
      if (host !== created) return
      // Pre-transfer boot crashes reject `bootstrap()` directly without poisoning recovery mode.
      if (bootstrappedResult !== null || documents.size > 0) fail(error)
    })
    return created
  }

  function bootstrap(signal?: AbortSignal): Promise<{ workerTimeOrigin: number }> {
    if (disposed) return Promise.reject(new Error('Canvas worker pool is disposed'))
    if (failure) return Promise.reject(failure)
    if (bootstrappedResult) return raceAbort(Promise.resolve(bootstrappedResult), signal)

    if (!bootstrapPromise) {
      const activeHost = ensureHost()
      const loading = activeHost.bootstrap().then(
        (result) => {
          if (host === activeHost && !disposed && !failure) {
            bootstrappedResult = result
          }
          return result
        },
        (error: unknown) => {
          const normalized = toError(error)
          if (host === activeHost) detachHost()?.dispose()
          throw normalized
        }
      )
      bootstrapPromise = loading
      // Prevent unhandled rejection when every waiter aborts before the shared boot settles.
      void loading.catch(() => undefined)
    }

    return raceAbort(bootstrapPromise, signal)
  }

  function createDocumentEntry(editor: Editor, activeHost: CanvasWorkerHost): SharedDocumentEntry {
    const documentId = `doc-${randomHex(8)}`
    const subscribers = new Set<SharedDocumentSubscriber>()
    let lastSyncedGraph: SceneGraph | null = null
    let deltaTracker: WorkerGraphDeltaTracker | null = null

    const isLive = () => !entry.disposed && host === activeHost
    const broadcastRevision = (revision: number) => {
      for (const sub of Array.from(subscribers)) sub.onRevisionSent(revision)
    }
    const broadcastDirty = () => {
      for (const sub of Array.from(subscribers)) sub.onDirty?.()
    }

    const syncSnapshot = (): number => {
      if (!isLive()) return entry.revision
      deltaTracker?.stop()
      deltaTracker = null
      entry.revision++
      const graph = editor.graph
      lastSyncedGraph = graph
      broadcastRevision(entry.revision)
      activeHost.syncDocument(documentId, graph, entry.revision)
      deltaTracker = trackWorkerGraphDeltas(
        graph,
        ({ delta, transfer }) => {
          if (!isLive() || editor.graph !== graph) return
          entry.revision++
          broadcastRevision(entry.revision)
          activeHost.applyDocumentDelta(documentId, entry.revision, delta, transfer)
        },
        { onDirty: broadcastDirty }
      )
      return entry.revision
    }

    const scheduleIfDirty = (): boolean => {
      if (!isLive() || entry.revision === 0) return false
      if (editor.graph !== lastSyncedGraph) return true
      if (!deltaTracker?.hasPendingChanges()) return false
      deltaTracker.schedule()
      return true
    }

    const sync: WorkerDocumentSync = {
      get revision() {
        return entry.revision
      },
      ensureSynced() {
        if (entry.revision === 0 || editor.graph !== lastSyncedGraph) return syncSnapshot()
        return entry.revision
      },
      flush() {
        if (!isLive()) return entry.revision
        if (entry.revision === 0 || editor.graph !== lastSyncedGraph) return syncSnapshot()
        deltaTracker?.flush()
        return entry.revision
      },
      scheduleIfDirty,
      markForgottenImage(hash) {
        deltaTracker?.markForgottenImage(hash)
      },
      markRedrawNode(nodeId) {
        deltaTracker?.markRedrawNode(nodeId)
      },
      subscribe(onRevisionSent, onDirty) {
        const subscriber: SharedDocumentSubscriber = { onRevisionSent, onDirty }
        subscribers.add(subscriber)
        return () => {
          subscribers.delete(subscriber)
        }
      }
    }

    const fonts = options.fonts ?? fontManager
    const forwardBlocked = (
      graph: SceneGraph,
      block: readonly string[],
      unblock: readonly string[]
    ) => {
      if (!isLive() || graph !== editor.graph || entry.revision === 0) return
      entry.revision++
      broadcastRevision(entry.revision)
      activeHost.updateBlockedNodes(documentId, entry.revision, block, unblock)
    }
    const onSettingsChanged = () => {
      if (scheduleIfDirty()) broadcastDirty()
    }
    const stopGraphReplaced = editor.onEditorEvent('graph:replaced', () => {
      if (isLive() && entry.revision > 0) syncSnapshot()
    })
    const stopColorSpace = editor.onEditorEvent('document:color-space-changed', onSettingsChanged)
    const stopKind = editor.onEditorEvent('document:kind-changed', onSettingsChanged)
    const stopLibraries = editor.onEditorEvent('document:libraries-changed', onSettingsChanged)
    const stopNodesBlocked = fonts.onNodesBlocked((graph, ids) => forwardBlocked(graph, ids, []))
    const stopNodesUnblocked = fonts.onNodesUnblocked((graph, ids) =>
      forwardBlocked(graph, [], ids)
    )

    const entry: SharedDocumentEntry = {
      documentId,
      host: activeHost,
      sync,
      subscribers,
      stopListeners() {
        deltaTracker?.stop()
        deltaTracker = null
        stopGraphReplaced()
        stopColorSpace()
        stopKind()
        stopLibraries()
        stopNodesBlocked()
        stopNodesUnblocked()
      },
      refCount: 0,
      revision: 0,
      disposed: false
    }
    return entry
  }

  function acquireDocument(editor: Editor): SharedWorkerDocumentLease {
    const activeHost = ensureHost()
    let entry = documents.get(editor)
    if (!entry) {
      entry = createDocumentEntry(editor, activeHost)
      documents.set(editor, entry)
    }
    entry.refCount++
    const bound = entry
    let released = false

    return {
      documentId: bound.documentId,
      host: bound.host,
      sync: bound.sync,
      release() {
        if (released) return
        released = true
        if (bound.disposed) return
        bound.refCount--
        if (bound.refCount > 0) return
        bound.disposed = true
        bound.stopListeners()
        bound.subscribers.clear()
        documents.delete(editor)
        if (host === bound.host && bound.revision > 0) {
          bound.host.disposeDocument(bound.documentId)
        }
      }
    }
  }

  function fail(error: Error): void {
    if (disposed || failure !== null) return
    failure = error
    clearDocuments()
    detachHost()?.dispose()
    for (const listener of Array.from(failureListeners)) listener(error)
  }

  function onFailure(listener: (error: Error) => void): () => void {
    failureListeners.add(listener)
    return () => {
      failureListeners.delete(listener)
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    clearDocuments()
    detachHost()?.dispose()
    failureListeners.clear()
  }

  return {
    bootstrap,
    acquireDocument,
    fail,
    isFailed: () => failure !== null,
    getFailure: () => failure,
    onFailure,
    getDocumentRefCount: (editor) => documents.get(editor)?.refCount ?? 0,
    getActiveDocumentCount: () => documents.size,
    dispose
  }
}

let defaultSharedPool: SharedCanvasWorkerPool | null = null

/** Returns the single page-scoped shared Render Worker pool, creating it lazily on first use. */
export function getSharedCanvasWorkerPool(baseURL?: string): SharedCanvasWorkerPool {
  defaultSharedPool ??= createSharedCanvasWorkerPool({ baseURL })
  return defaultSharedPool
}

/** Disposes and clears the default page-scoped shared Render Worker pool (intended for tests). */
export function resetSharedCanvasWorkerPool(): void {
  defaultSharedPool?.dispose()
  defaultSharedPool = null
}
