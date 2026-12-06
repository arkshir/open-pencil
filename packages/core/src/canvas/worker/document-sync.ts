import type { SceneGraph } from '@open-pencil/scene-graph'

import type { Editor } from '#core/editor'
import { fontManager, type FontManager } from '#core/text/font/manager'

import { trackWorkerGraphDeltas, type WorkerGraphDeltaTracker } from './deltas'
import type { CanvasWorkerHost } from './host'

/** Shared document mirror coordinator used when one or more panes view the same `Editor`. */
export interface WorkerDocumentSync {
  readonly revision: number
  ensureSynced(): number
  flush(): number
  scheduleIfDirty(): boolean
  markForgottenImage(hash: string): void
  markRedrawNode(nodeId: string): void
  subscribe(onRevisionSent: (revision: number) => void, onDirty?: () => void): () => void
}

/** Owned {@link WorkerDocumentSync} instance with explicit listener teardown. */
export interface OwnedWorkerDocumentSync extends WorkerDocumentSync {
  dispose(): void
}

/** Options for {@link createWorkerDocumentSync}. */
export interface WorkerDocumentSyncOptions {
  host: CanvasWorkerHost
  editor: Editor
  documentId: string
  fonts?: FontManager
  isLive?: () => boolean
  shouldSyncOnGraphReplaced?: () => boolean
  onBeforeGraphReplaced?: () => void
}

interface DocumentSyncSubscriber {
  onRevisionSent: (revision: number) => void
  onDirty?: () => void
}

/**
 * Coordinates snapshot syncing, incremental delta tracking, document-settings observation, and
 * font-blocked node forwarding for a single mirrored `Editor` document.
 */
export function createWorkerDocumentSync(
  options: WorkerDocumentSyncOptions
): OwnedWorkerDocumentSync {
  const { host, editor, documentId } = options
  const fonts = options.fonts ?? fontManager
  const subscribers = new Set<DocumentSyncSubscriber>()

  let revision = 0
  let lastSyncedGraph: SceneGraph | null = null
  let deltaTracker: WorkerGraphDeltaTracker | null = null
  let disposed = false

  const isLive = () => !disposed && (options.isLive?.() ?? true)

  function broadcastRevision(nextRevision: number): void {
    for (const sub of Array.from(subscribers)) sub.onRevisionSent(nextRevision)
  }

  function broadcastDirty(): void {
    for (const sub of Array.from(subscribers)) sub.onDirty?.()
  }

  function syncSnapshot(): number {
    if (!isLive()) return revision
    deltaTracker?.stop()
    deltaTracker = null
    revision++
    const graph = editor.graph
    lastSyncedGraph = graph
    broadcastRevision(revision)
    host.syncDocument(documentId, graph, revision)
    deltaTracker = trackWorkerGraphDeltas(
      graph,
      ({ delta, transfer }) => {
        if (!isLive() || editor.graph !== graph) return
        revision++
        broadcastRevision(revision)
        host.applyDocumentDelta(documentId, revision, delta, transfer)
      },
      { onDirty: broadcastDirty }
    )
    return revision
  }

  function scheduleIfDirty(): boolean {
    if (!isLive() || revision === 0) return false
    if (editor.graph !== lastSyncedGraph) return true
    if (!deltaTracker?.hasPendingChanges()) return false
    deltaTracker.schedule()
    return true
  }

  function forwardBlocked(
    graph: SceneGraph,
    block: readonly string[],
    unblock: readonly string[]
  ): void {
    if (!isLive() || graph !== editor.graph || revision === 0) return
    revision++
    broadcastRevision(revision)
    host.updateBlockedNodes(documentId, revision, block, unblock)
  }

  const onSettingsChanged = () => {
    if (scheduleIfDirty()) broadcastDirty()
  }

  const stopGraphReplaced = editor.onEditorEvent('graph:replaced', () => {
    if (!isLive()) return
    const shouldSync = options.shouldSyncOnGraphReplaced
      ? options.shouldSyncOnGraphReplaced()
      : revision > 0
    if (!shouldSync) return
    options.onBeforeGraphReplaced?.()
    syncSnapshot()
  })
  const stopColorSpace = editor.onEditorEvent('document:color-space-changed', onSettingsChanged)
  const stopKind = editor.onEditorEvent('document:kind-changed', onSettingsChanged)
  const stopLibraries = editor.onEditorEvent('document:libraries-changed', onSettingsChanged)
  const stopNodesBlocked = fonts.onNodesBlocked((graph, ids) => forwardBlocked(graph, ids, []))
  const stopNodesUnblocked = fonts.onNodesUnblocked((graph, ids) => forwardBlocked(graph, [], ids))

  return {
    get revision() {
      return revision
    },
    ensureSynced() {
      if (revision === 0 || editor.graph !== lastSyncedGraph) return syncSnapshot()
      return revision
    },
    flush() {
      if (!isLive()) return revision
      if (revision === 0 || editor.graph !== lastSyncedGraph) return syncSnapshot()
      deltaTracker?.flush()
      return revision
    },
    scheduleIfDirty,
    markForgottenImage(hash) {
      deltaTracker?.markForgottenImage(hash)
    },
    markRedrawNode(nodeId) {
      deltaTracker?.markRedrawNode(nodeId)
    },
    subscribe(onRevisionSent, onDirty) {
      const subscriber: DocumentSyncSubscriber = { onRevisionSent, onDirty }
      subscribers.add(subscriber)
      return () => {
        subscribers.delete(subscriber)
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      deltaTracker?.stop()
      deltaTracker = null
      stopGraphReplaced()
      stopColorSpace()
      stopKind()
      stopLibraries()
      stopNodesBlocked()
      stopNodesUnblocked()
      subscribers.clear()
    }
  }
}
