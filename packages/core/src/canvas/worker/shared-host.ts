import { createDeferred } from '@open-pencil/std/async'
import { toError } from '@open-pencil/std/errors'
import { randomHex } from '@open-pencil/std/random'
import { BACKOFF, backoffDelay, type Backoff } from '@open-pencil/std/timing'

import type { Editor } from '#core/editor'

import {
  createWorkerDocumentSync,
  type OwnedWorkerDocumentSync,
  type WorkerDocumentSync
} from './document-sync'
import { createCanvasWorkerHost, type CanvasWorkerHost, type CanvasWorkerHostOptions } from './host'

/** Options for {@link createSharedCanvasWorkerPool}. */
export interface SharedCanvasWorkerPoolOptions extends CanvasWorkerHostOptions {
  /** Clock in milliseconds used to track failure retry cooldown (injectable for tests). */
  now?: () => number
  /** Retry backoff schedule applied after a worker failure before new mounts retry worker mode. */
  backoff?: Backoff
}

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

interface SharedDocumentEntry {
  readonly documentId: string
  readonly host: CanvasWorkerHost
  readonly sync: OwnedWorkerDocumentSync
  refCount: number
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
  const now = options.now ?? (() => Date.now())
  const backoff = options.backoff ?? BACKOFF.retry

  let host: CanvasWorkerHost | null = null
  let stopHostErrors: (() => void) | null = null
  let bootstrapPromise: Promise<{ workerTimeOrigin: number }> | null = null
  let bootstrappedResult: { workerTimeOrigin: number } | null = null
  let bootstrappedAt: number | null = null
  let failure: Error | null = null
  let failureCount = 0
  let retryAfterMs = 0
  let disposed = false

  const documents = new Map<Editor, SharedDocumentEntry>()
  const failureListeners = new Set<(error: Error) => void>()

  function activeFailure(): Error | null {
    if (failure === null) return null
    if (now() >= retryAfterMs) {
      failure = null
      return null
    }
    return failure
  }

  function clearDocuments(): void {
    for (const entry of documents.values()) {
      entry.disposed = true
      entry.sync.dispose()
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
    bootstrappedAt = null
    return active
  }

  function ensureHost(): CanvasWorkerHost {
    if (disposed) throw new Error('Canvas worker pool is disposed')
    const currentFailure = activeFailure()
    if (currentFailure) throw currentFailure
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
    const currentFailure = activeFailure()
    if (currentFailure) return Promise.reject(currentFailure)
    if (bootstrappedResult) return raceAbort(Promise.resolve(bootstrappedResult), signal)

    if (!bootstrapPromise) {
      const activeHost = ensureHost()
      const loading = activeHost.bootstrap().then(
        (result) => {
          if (host === activeHost && !disposed && activeFailure() === null) {
            bootstrappedResult = result
            bootstrappedAt = now()
          }
          return result
        },
        (error: unknown) => {
          const normalized = toError(error)
          if (host === activeHost) fail(normalized)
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
    const entry: SharedDocumentEntry = {
      documentId,
      host: activeHost,
      sync: createWorkerDocumentSync({
        host: activeHost,
        editor,
        documentId,
        fonts: options.fonts,
        isLive: () => !entry.disposed && host === activeHost
      }),
      refCount: 0,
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
        const syncedRevision = bound.sync.revision
        bound.sync.dispose()
        documents.delete(editor)
        if (host === bound.host && syncedRevision > 0) {
          bound.host.disposeDocument(bound.documentId)
        }
      }
    }
  }

  function fail(error: Error): void {
    if (disposed || activeFailure() !== null) return
    const currentMs = now()
    if (bootstrappedAt !== null && currentMs - bootstrappedAt >= backoff.capMs) {
      failureCount = 0
    }
    const delayMs = backoffDelay(failureCount, backoff)
    failureCount++
    failure = error
    retryAfterMs = currentMs + delayMs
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
    isFailed: () => activeFailure() !== null,
    getFailure: () => activeFailure(),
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
