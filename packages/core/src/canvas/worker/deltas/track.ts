import { isEqual } from 'es-toolkit/predicate'

import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'

import { createWorkerImageSyncTracker } from '#core/canvas/worker/images'
import type {
  WorkerGraphDelta,
  WorkerNodePreviewUpdate,
  WorkerNodeUpsert,
  WorkerStructureInvalidation
} from '#core/canvas/worker/protocol'
import { settingsSnapshot } from '#core/kiwi/fig/session/archive/changes'

/** Emitted incremental delta paired with the copied `ArrayBuffer` transfer list for new images. */
export interface WorkerDeltaBatch {
  delta: WorkerGraphDelta
  transfer: Transferable[]
}

/** Options for {@link trackWorkerGraphDeltas}. */
export interface WorkerGraphDeltaTrackerOptions {
  /** Invoked synchronously when the first pending change arrives before the batch is flushed. */
  onDirty?: () => void
}

/** Main-thread incremental tracker observing a single `SceneGraph` instance for one worker mirror. */
export interface WorkerGraphDeltaTracker {
  /** Schedules a microtask flush (used when external non-graph events such as settings fire). */
  schedule(): void
  /** Marks an image hash as forgotten so its bytes re-transfer and worker caches evict it. */
  markForgottenImage(hash: string): void
  /** Records an explicit `redrawNode(id)` request to replay on worker renderers. */
  markRedrawNode(nodeId: string): void
  /** Returns whether any node, preview, variable, collection, image, or setting change awaits flush. */
  hasPendingChanges(): boolean
  /** Flushes all coalesced changes immediately; returns `true` when a batch was emitted. */
  flush(): boolean
  /** Unsubscribes from the graph and cancels any queued microtask flush. */
  stop(): void
}

function addKeys(target: Map<string, Set<string>>, id: string, keys: Iterable<string>): void {
  let set = target.get(id)
  if (!set) {
    set = new Set()
    target.set(id, set)
  }
  for (const key of keys) set.add(key)
}

function cycleSafeDepth(graph: SceneGraph, node: SceneNode): number {
  let depth = 0
  const visited = new Set<string>([node.id])
  let parentId = node.parentId
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId)
    depth++
    parentId = graph.getNode(parentId)?.parentId ?? null
  }
  return depth
}

function buildPreviewPatch(node: SceneNode, keys: ReadonlySet<string>): WorkerNodePreviewUpdate {
  const changes: Partial<SceneNode> = {}
  const absent: string[] = []
  for (const key of keys) {
    if (Object.hasOwn(node, key)) {
      const value: unknown = Reflect.get(node, key)
      if (value === undefined) absent.push(key)
      else Reflect.set(changes, key, value)
    } else {
      absent.push(key)
    }
  }
  const patch: WorkerNodePreviewUpdate = {
    id: node.id,
    changes,
    editedFields: [...node.source.editedFields]
  }
  if (absent.length > 0) patch.absent = absent
  return patch
}

function buildNodeUpsert(
  node: SceneNode,
  isCreated: boolean,
  keys: ReadonlySet<string> | undefined,
  directMutation: boolean
): WorkerNodeUpsert {
  const entry: WorkerNodeUpsert = { node }
  if (!isCreated && keys && keys.size > 0) entry.changedKeys = [...keys]
  if (directMutation) entry.directMutation = true
  return entry
}

function snapshotRecords<T>(
  ids: Iterable<string>,
  store: ReadonlyMap<string, T>
): Array<[string, T | null]> {
  const entries: Array<[string, T | null]> = []
  for (const id of ids) entries.push([id, store.get(id) ?? null])
  return entries
}

function hasImageDiff(imageDiff: {
  images: readonly unknown[]
  removedImages: readonly unknown[]
  forgottenImages: readonly unknown[]
}): boolean {
  return (
    imageDiff.images.length > 0 ||
    imageDiff.removedImages.length > 0 ||
    imageDiff.forgottenImages.length > 0
  )
}

/**
 * Observes `graph` via both `observeNodeChanges` (without `pause`/`resume`, so `runOutsideEdits`,
 * undo/redo, and peer collaboration edits mirror in causal order) and `onNodeEvents` (preserving
 * exact `changedKeys`, structural events, and preview tags). Coalesces synchronous mutations —
 * including `isApplyingLayout`, `isApplyingImportedState`, and `isApplyingDerivedLayout` — into a
 * single microtask batch.
 */
export function trackWorkerGraphDeltas(
  graph: SceneGraph,
  emit: (batch: WorkerDeltaBatch) => void,
  options: WorkerGraphDeltaTrackerOptions = {}
): WorkerGraphDeltaTracker {
  const imageSync = createWorkerImageSyncTracker()
  imageSync.seed(graph)

  let lastSettings = settingsSnapshot(graph)
  let lastPreviewVersion = graph.positionPreviewVersion
  let scheduled = false
  let stopped = false

  const touchedNodes = new Set<string>()
  const createdNodes = new Set<string>()
  const deletedNodes = new Set<string>()
  const unexplainedDirect = new Set<string>()
  const committedKeys = new Map<string, Set<string>>()
  const previewKeys = new Map<string, Set<string>>()
  const structural: WorkerStructureInvalidation[] = []
  const structuralSeen = new Set<string>()
  const redrawNodes = new Set<string>()
  const pendingVariables = new Set<string>()
  const pendingCollections = new Set<string>()

  function schedule(): void {
    if (stopped || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      if (stopped) return
      flush()
    })
  }

  function markDirtyAndSchedule(): void {
    if (stopped) return
    options.onDirty?.()
    schedule()
  }

  function recordStructure(nodeId: string, parentId: string | null): void {
    const key = `${nodeId}\u0000${parentId ?? ''}`
    if (structuralSeen.has(key)) return
    structuralSeen.add(key)
    structural.push({ nodeId, parentId })
  }

  function promotePreviewToCommitted(id: string): void {
    const previewed = previewKeys.get(id)
    if (!previewed) return
    addKeys(committedKeys, id, previewed)
    previewKeys.delete(id)
  }

  function clearUnexplained(id: string | null | undefined): void {
    if (id) unexplainedDirect.delete(id)
  }

  function hasPendingNodeOrRecordState(): boolean {
    return (
      touchedNodes.size > 0 ||
      previewKeys.size > 0 ||
      deletedNodes.size > 0 ||
      structural.length > 0 ||
      redrawNodes.size > 0 ||
      pendingVariables.size > 0 ||
      pendingCollections.size > 0 ||
      graph.positionPreviewVersion !== lastPreviewVersion
    )
  }

  function hasPendingChanges(): boolean {
    if (stopped) return false
    return (
      hasPendingNodeOrRecordState() ||
      imageSync.hasChanges(graph) ||
      !isEqual(lastSettings, settingsSnapshot(graph))
    )
  }

  function resetPending(): void {
    touchedNodes.clear()
    createdNodes.clear()
    deletedNodes.clear()
    unexplainedDirect.clear()
    committedKeys.clear()
    previewKeys.clear()
    structural.length = 0
    structuralSeen.clear()
    redrawNodes.clear()
    pendingVariables.clear()
    pendingCollections.clear()
  }

  function collectUpsertsAndRemoved(): {
    upserts: WorkerNodeUpsert[]
    removed: string[]
    seenRemoved: Set<string>
  } {
    const upserts: WorkerNodeUpsert[] = []
    const removed: string[] = []
    const seenRemoved = new Set<string>()
    for (const id of new Set([...touchedNodes, ...deletedNodes])) {
      const node = graph.getNode(id)
      if (!node) {
        seenRemoved.add(id)
        removed.push(id)
        continue
      }
      const isCreated = createdNodes.has(id) && !deletedNodes.has(id)
      const direct = !isCreated && (unexplainedDirect.has(id) || deletedNodes.has(id))
      upserts.push(buildNodeUpsert(node, isCreated, committedKeys.get(id), direct))
    }
    const depths = new Map(
      upserts.map((entry) => [entry.node.id, cycleSafeDepth(graph, entry.node)])
    )
    upserts.sort(
      (left, right) => (depths.get(left.node.id) ?? 0) - (depths.get(right.node.id) ?? 0)
    )
    return { upserts, removed, seenRemoved }
  }

  function collectPreviews(seenRemoved: ReadonlySet<string>): WorkerNodePreviewUpdate[] {
    const previews: WorkerNodePreviewUpdate[] = []
    for (const [id, keys] of previewKeys) {
      if (touchedNodes.has(id) || seenRemoved.has(id)) continue
      const node = graph.getNode(id)
      if (node) previews.push(buildPreviewPatch(node, keys))
    }
    return previews
  }

  function flush(): boolean {
    scheduled = false
    if (stopped) return false

    const nextSettings = settingsSnapshot(graph)
    const settingsChanged = !isEqual(lastSettings, nextSettings)
    const imageDiff = imageSync.diff(graph)

    if (!hasPendingNodeOrRecordState() && !settingsChanged && !hasImageDiff(imageDiff)) {
      return false
    }

    const { upserts, removed, seenRemoved } = collectUpsertsAndRemoved()
    const previews = collectPreviews(seenRemoved)
    const delta: WorkerGraphDelta = {
      nodes: upserts,
      previews,
      removed,
      structural: [...structural],
      redrawNodes: [...redrawNodes],
      variables: snapshotRecords(pendingVariables, graph.variables),
      collections: snapshotRecords(pendingCollections, graph.variableCollections),
      images: imageDiff.images,
      removedImages: imageDiff.removedImages,
      forgottenImages: imageDiff.forgottenImages
    }
    if (settingsChanged) delta.settings = nextSettings
    if (previews.length > 0 || graph.positionPreviewVersion !== lastPreviewVersion) {
      delta.positionPreviewVersion = graph.positionPreviewVersion
    }

    lastSettings = nextSettings
    lastPreviewVersion = graph.positionPreviewVersion
    resetPending()
    emit({ delta, transfer: imageDiff.transfer })
    return true
  }

  // Omit `pause`/`resume` intentionally so `runOutsideEdits` (undo/redo and peer collab) mirrors.
  const stopChanges = graph.observeNodeChanges({
    before(node) {
      promotePreviewToCommitted(node.id)
      touchedNodes.add(node.id)
      unexplainedDirect.add(node.id)
      markDirtyAndSchedule()
    },
    created(node) {
      createdNodes.add(node.id)
      touchedNodes.add(node.id)
      unexplainedDirect.delete(node.id)
      markDirtyAndSchedule()
    },
    previewed() {
      markDirtyAndSchedule()
    },
    beforeRecord(kind, id) {
      if (kind === 'variable') pendingVariables.add(id)
      else pendingCollections.add(id)
      markDirtyAndSchedule()
    }
  })

  const stopEvents = graph.onNodeEvents({
    created(node) {
      createdNodes.add(node.id)
      touchedNodes.add(node.id)
      if (node.parentId) touchedNodes.add(node.parentId)
      clearUnexplained(node.id)
      clearUnexplained(node.parentId)
      recordStructure(node.id, node.parentId)
      markDirtyAndSchedule()
    },
    updated(id, changes) {
      promotePreviewToCommitted(id)
      touchedNodes.add(id)
      clearUnexplained(id)
      addKeys(committedKeys, id, Object.keys(changes))
      markDirtyAndSchedule()
    },
    previewUpdated(id, changes) {
      const keys = Object.keys(changes)
      if (touchedNodes.has(id)) addKeys(committedKeys, id, keys)
      else addKeys(previewKeys, id, keys)
      markDirtyAndSchedule()
    },
    deleted(id, parentId) {
      deletedNodes.add(id)
      previewKeys.delete(id)
      if (parentId) touchedNodes.add(parentId)
      clearUnexplained(id)
      clearUnexplained(parentId)
      recordStructure(id, parentId)
      markDirtyAndSchedule()
    },
    reparented(nodeId, oldParentId, newParentId) {
      touchedNodes.add(nodeId)
      if (oldParentId) touchedNodes.add(oldParentId)
      touchedNodes.add(newParentId)
      clearUnexplained(nodeId)
      clearUnexplained(oldParentId)
      clearUnexplained(newParentId)
      recordStructure(nodeId, newParentId)
      recordStructure(nodeId, oldParentId)
      markDirtyAndSchedule()
    },
    reordered(nodeId, parentId, _index, previousParentId) {
      touchedNodes.add(nodeId)
      touchedNodes.add(parentId)
      if (previousParentId) touchedNodes.add(previousParentId)
      clearUnexplained(nodeId)
      clearUnexplained(parentId)
      clearUnexplained(previousParentId)
      recordStructure(nodeId, parentId)
      if (previousParentId && previousParentId !== parentId) {
        recordStructure(nodeId, previousParentId)
      }
      markDirtyAndSchedule()
    }
  })

  return {
    schedule,
    markForgottenImage(hash) {
      imageSync.markForgotten(hash)
      markDirtyAndSchedule()
    },
    markRedrawNode(nodeId) {
      redrawNodes.add(nodeId)
      markDirtyAndSchedule()
    },
    hasPendingChanges,
    flush,
    stop() {
      if (stopped) return
      stopped = true
      scheduled = false
      stopChanges()
      stopEvents()
      resetPending()
      imageSync.clear()
    }
  }
}
