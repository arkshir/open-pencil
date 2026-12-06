import { isEqual } from 'es-toolkit/predicate'

import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'

import { applyWorkerImageDelta, type WorkerImageRenderer } from '#core/canvas/worker/images'
import type { WorkerGraphDelta, WorkerNodeUpsert } from '#core/canvas/worker/protocol'
import {
  invalidateRenderersForNodeChange,
  invalidateRenderersForStructure,
  type GraphEventRenderer
} from '#core/editor/graph-events'

/** Renderer surface required to replay worker delta invalidations with main-thread parity. */
export type WorkerDeltaRenderer = GraphEventRenderer &
  WorkerImageRenderer & {
    redrawNode(nodeId: string, graph?: SceneGraph): void
  }

/** Surface record shape needed when routing a document delta inside the worker runtime. */
export interface WorkerDeltaSurfaceTarget {
  readonly documentId: string
  readonly disposed: boolean
  readonly released?: boolean
  readonly contextLost?: boolean
  readonly renderer: WorkerDeltaRenderer | null
  readonly latestRender: {
    readonly documentRevision: number
    readonly state: { readonly currentPageId: string }
  } | null
  readonly lastAck: { readonly documentRevision: number } | null
  dirty: boolean
}

function changesFromKeys(
  node: SceneNode,
  keys: ReadonlySet<string>,
  absent: ReadonlySet<string>
): Partial<SceneNode> {
  const changes: Partial<SceneNode> = {}
  for (const key of keys) {
    Reflect.set(changes, key, absent.has(key) ? undefined : Reflect.get(node, key))
  }
  return changes
}

function diffNodeKeys(current: SceneNode, next: SceneNode): string[] {
  const changed: string[] = []
  for (const key of new Set([...Object.keys(current), ...Object.keys(next)])) {
    if (key === 'source') continue
    if (!isEqual(Reflect.get(current, key), Reflect.get(next, key))) changed.push(key)
  }
  return changed
}

function stripDetachedChildren(graph: SceneGraph, id: string): void {
  const node = graph.getNode(id)
  if (!node) return
  const retained = node.childIds.filter((childId) => graph.getNode(childId)?.parentId === id)
  if (retained.length !== node.childIds.length) {
    graph.restoreNodeProperties(id, { childIds: retained }, [])
  }
}

function applyMapEntries<T>(
  target: Map<string, T>,
  entries: ReadonlyArray<[string, T | null]>
): void {
  for (const [id, value] of entries) {
    if (value) target.set(id, value)
    else target.delete(id)
  }
}

function applyNodeUpsert(
  graph: SceneGraph,
  rendererList: readonly WorkerDeltaRenderer[],
  upsert: WorkerNodeUpsert,
  deferredUpdates: Array<{ id: string; changes: Partial<SceneNode> }>
): void {
  const { node } = upsert
  const current = graph.getNode(node.id)
  if (!current) {
    graph.createNodeWithId(node.id, node.type, node.parentId, node)
    return
  }
  if (current.type !== node.type) {
    const parent = current.parentId ? graph.getNode(current.parentId) : undefined
    const savedChildren = parent ? [...parent.childIds] : null
    stripDetachedChildren(graph, current.id)
    graph.deleteNode(current.id)
    for (const renderer of rendererList) renderer.forgetNode(current.id)
    graph.createNodeWithId(node.id, node.type, node.parentId, node)
    if (parent && savedChildren && current.parentId === node.parentId) {
      parent.childIds = savedChildren
    }
    return
  }
  const absentKeys = (Object.keys(current) as (keyof SceneNode)[]).filter((key) => !(key in node))
  const invalidationKeys = new Set<string>(upsert.changedKeys)
  for (const key of absentKeys) invalidationKeys.add(key)
  if (upsert.directMutation) {
    for (const key of diffNodeKeys(current, node)) invalidationKeys.add(key)
  }
  graph.restoreNodeProperties(node.id, node, absentKeys)
  if (invalidationKeys.size > 0) {
    deferredUpdates.push({
      id: node.id,
      changes: changesFromKeys(node, invalidationKeys, new Set(absentKeys))
    })
  }
}

function applyRemovedNodes(
  graph: SceneGraph,
  rendererList: readonly WorkerDeltaRenderer[],
  removed: readonly string[]
): void {
  for (const id of removed) stripDetachedChildren(graph, id)
  for (const id of removed) {
    const removing = graph.getNode(id)
    if (removing?.source.id) {
      for (const renderer of rendererList) renderer.redrawPatternTargetsAround(id)
    }
    graph.deleteNode(id)
    for (const renderer of rendererList) renderer.forgetNode(id)
  }
}

/**
 * Applies a validated {@link WorkerGraphDelta} to the worker's mirrored `SceneGraph` and runs full
 * invalidation parity across every attached surface renderer for that document.
 */
export function applyWorkerGraphDelta(
  graph: SceneGraph,
  renderers: Iterable<WorkerDeltaRenderer>,
  delta: WorkerGraphDelta
): void {
  const rendererList = [...renderers]
  const deferredUpdates: Array<{ id: string; changes: Partial<SceneNode> }> = []

  // `applyImportedStateDuring` also preserves source metadata so `editedFields` and bound-paint
  // provenance stay identical to the main thread without re-deriving them inside the worker.
  graph.applyImportedStateDuring(() => {
    for (const upsert of delta.nodes) {
      applyNodeUpsert(graph, rendererList, upsert, deferredUpdates)
    }
    applyRemovedNodes(graph, rendererList, delta.removed)
    applyMapEntries(graph.variables, delta.variables)
    applyMapEntries(graph.variableCollections, delta.collections)
    if (delta.settings) {
      graph.documentColorSpace = delta.settings.colorSpace
      graph.documentKind = delta.settings.kind
      graph.enabledLibraries = new Map(delta.settings.libraries)
    }
  })

  applyWorkerImageDelta(graph, rendererList, delta)

  for (const update of deferredUpdates) {
    invalidateRenderersForNodeChange(graph, rendererList, update.id, update.changes, {
      preview: false
    })
  }

  for (const entry of delta.structural) {
    invalidateRenderersForStructure(graph, rendererList, entry.nodeId, entry.parentId)
  }

  if (delta.previews.length > 0) {
    graph.clearAbsPosCache()
    for (const preview of delta.previews) {
      const node = graph.getNode(preview.id)
      if (!node) continue
      Object.assign(node, preview.changes)
      const invalidationChanges: Partial<SceneNode> = { ...preview.changes }
      for (const key of preview.absent ?? []) {
        Reflect.deleteProperty(node, key)
        Reflect.set(invalidationChanges, key, undefined)
      }
      if (preview.editedFields !== undefined) {
        node.source = { ...node.source, editedFields: preview.editedFields }
      }
      invalidateRenderersForNodeChange(graph, rendererList, preview.id, invalidationChanges, {
        preview: true
      })
    }
  }

  if (delta.positionPreviewVersion !== undefined) {
    graph.positionPreviewVersion = delta.positionPreviewVersion
  }

  for (const nodeId of delta.redrawNodes) {
    for (const renderer of rendererList) renderer.redrawNode(nodeId, graph)
  }
}

/**
 * Applies an `apply-delta` revision to `doc` when strictly newer, invalidates every active
 * surface mirrored from `documentId`, and wakes any surface whose queued render awaited it.
 */
export function applyDocumentDeltaToSurfaces<T extends WorkerDeltaSurfaceTarget>(
  doc: { graph: SceneGraph; revision: number } | undefined,
  surfaces: Iterable<T>,
  command: { documentId: string; documentRevision: number; delta: WorkerGraphDelta },
  wakeSurface: (surface: T) => void
): void {
  const { documentId, documentRevision, delta } = command
  if (!doc || documentRevision <= doc.revision) return
  doc.revision = documentRevision
  const targets = [...surfaces].filter(
    (record) => record.documentId === documentId && !record.disposed
  )
  applyWorkerGraphDelta(
    doc.graph,
    targets.flatMap((record) => (record.renderer ? [record.renderer] : [])),
    delta
  )
  for (const record of targets) {
    record.dirty = true
    if (record.released || record.contextLost || !record.renderer) continue
    const pending = record.latestRender
    if (
      pending &&
      doc.revision >= pending.documentRevision &&
      (record.lastAck?.documentRevision ?? 0) < doc.revision &&
      doc.graph.getNode(pending.state.currentPageId)
    ) {
      wakeSurface(record)
    }
  }
}
