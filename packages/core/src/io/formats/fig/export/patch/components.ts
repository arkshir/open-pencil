import { isEqual } from 'es-toolkit/predicate'

import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import { CORNER_FIELDS } from '@open-pencil/scene-graph/fields'
import { STYLE_LINK_FIELDS } from '@open-pencil/scene-graph/shared-styles'
import { slotPropertyId } from '@open-pencil/scene-graph/slots'

import type { ArchiveRecordOwners } from '#core/io/formats/fig/export/guid-index'
import { populatePendingFigPage } from '#core/kiwi/fig/population/client'
import type { FigArchiveAccess } from '#core/kiwi/fig/session/archive/access'
import {
  archiveBaseline,
  type ArchiveBaseline,
  type ArchiveChangeSummary
} from '#core/kiwi/fig/session/archive/changes'
import { readerCheckpoint } from '#core/kiwi/fig/session/document-state'

/**
 * Fields on a `COMPONENT` root whose edit never changes any `INSTANCE` record.
 * Unlike non-root descendants, an `INSTANCE` record writes its own root visual fields
 * (`opacity`, `blendMode`, corner radii, styles, layout grids) directly on the record, and
 * reopening lets those placed fields overwrite the component's (`createOccurrence`).
 */
const COMPONENT_ROOT_NEUTRAL_FIELDS: ReadonlySet<string> = new Set([
  'expanded',
  'symbolDescription'
])

/**
 * Non-root descendant fields inside a component whose edit never alters any instance's saved
 * `.fig` record (`derivedSymbolData` or `symbolOverrides`): layout and outlines never depend on
 * them, and instances either inherit them from the component layer's own record or keep their
 * own override untouched.
 *
 * Fields intentionally excluded:
 * - `fills`, `strokes`, `effects` (an instance overriding a paint/effect variable binding writes
 *   the merged paint/effect list on its override claim)
 * - geometry, layout, text, outlines, visibility, `clipsContent`, `boundVariables`,
 *   `variableModes`, component property fields, and `pluginData`
 */
const DESCENDANT_INSTANCE_NEUTRAL_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'opacity',
  'blendMode',
  'locked',
  'expanded',
  'exportSettings',
  ...CORNER_FIELDS,
  'layoutGrids',
  // `textStyleId` changes font metrics and text layout, which affects `derivedSymbolData`.
  ...STYLE_LINK_FIELDS.filter((field) => field !== 'textStyleId'),
  'symbolDescription'
])

/**
 * Walks `id`'s pre-edit ancestor chain in `baseline.before`, stopping on a parent cycle or at a
 * `CANVAS`, and returns the first node matching `predicate`.
 */
export function findBeforeAncestor(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  id: string,
  predicate: (node: SceneNode) => boolean
): SceneNode | undefined {
  if (!baseline) return undefined
  const before = baseline.before.get(id)
  if (!before) return undefined
  const seen = new Set<string>()
  for (let current: SceneNode | undefined = before; current && !seen.has(current.id); ) {
    seen.add(current.id)
    if (predicate(current)) return current
    if (current.type === 'CANVAS') return undefined
    const parentId: string | null = current.parentId
    current = parentId ? (baseline.before.get(parentId) ?? graph.getNode(parentId)) : undefined
  }
  return undefined
}

/** The component definition a record sits in now, if any. */
export function enclosingComponent(graph: SceneGraph, id: string): SceneNode | undefined {
  const found = graph.closest(id, (node) => node.type === 'COMPONENT' || node.type === 'CANVAS')
  return found?.type === 'COMPONENT' ? found : undefined
}

/**
 * The component definition `id` sits in now, plus the one it sat in before edits (e.g. when a
 * layer was reparented out of a component).
 */
export function enclosingComponents(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  id: string
): SceneNode[] {
  const current = enclosingComponent(graph, id)
  const prior = findBeforeAncestor(graph, baseline, id, (node) => node.type === 'COMPONENT')
  const priorLive = prior ? (graph.getNode(prior.id) ?? prior) : undefined
  if (!current) return priorLive ? [priorLive] : []
  if (!priorLive || priorLive.id === current.id) return [current]
  return [current, priorLive]
}

/**
 * Whether `node` is a nested instance, sits inside one, or sits inside a component slot.
 * Nested-instance overrides serialize their values into enclosing instances' `symbolOverrides`,
 * so editing even an already-overridden visual field on or inside one must propagate.
 */
function inSlotOrNestedInstance(graph: SceneGraph, node: SceneNode): boolean {
  const found = graph.closest(
    node.id,
    (current) =>
      current.type === 'INSTANCE' ||
      slotPropertyId(current) !== undefined ||
      current.type === 'COMPONENT' ||
      current.type === 'CANVAS'
  )
  return found !== undefined && (found.type === 'INSTANCE' || slotPropertyId(found) !== undefined)
}

/**
 * Whether editing `id` inside a component can alter any instance's saved `.fig` record.
 * Non-structural visual edits on non-root descendants outside slots and nested instances (and
 * metadata-only edits on the component root itself) live solely on that layer's own record, so
 * instances need neither rewrite nor unloaded-page hydration.
 */
export function componentEditAffectsInstances(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  id: string
): boolean {
  if (!baseline || baseline.created.has(id)) return true
  const before = baseline.before.get(id)
  const after = graph.getNode(id)
  if (!before || !after) return true
  if (before.parentId !== after.parentId || !isEqual(before.childIds, after.childIds)) return true
  if (inSlotOrNestedInstance(graph, after)) return true
  const neutralFields =
    after.type === 'COMPONENT' ? COMPONENT_ROOT_NEUTRAL_FIELDS : DESCENDANT_INSTANCE_NEUTRAL_FIELDS
  for (const key of Object.keys(after) as Array<keyof SceneNode>) {
    if (before[key] === after[key]) continue
    if (key === 'source') {
      if (before.source.id !== after.source.id) return true
      continue
    }
    if (neutralFields.has(key)) continue
    if (!isEqual(before[key], after[key])) return true
  }
  return false
}

/**
 * An edited component changes every instance of it, and so every component nesting one, unless
 * every edit inside the component is provably neutral to instance records. Layers queued by
 * earlier planning steps (`forced`, such as variant sets or variable-mode users) always propagate.
 */
export function addComponentInstances(
  graph: SceneGraph,
  touched: ReadonlySet<string>,
  forced: ReadonlySet<string>,
  add: (id: string) => string | null
): void {
  const baseline = archiveBaseline(graph)
  const visited = new Set<string>()
  const pending = [...forced]
  for (const id of touched) {
    if (!forced.has(id) && componentEditAffectsInstances(graph, baseline, id)) pending.push(id)
  }
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    for (const component of enclosingComponents(graph, baseline, id)) {
      if (visited.has(component.id)) continue
      visited.add(component.id)
      for (const instanceId of graph.instanceIndex.get(component.id) ?? []) {
        const owner = add(instanceId)
        if (owner) pending.push(owner)
      }
    }
  }
}

/** Components holding instance-affecting edits, by archive GUID, for finding pages that use them. */
function editedComponents(
  graph: SceneGraph,
  changes: ArchiveChangeSummary,
  byNode: ReadonlyMap<string, string>
): string[] {
  const baseline = archiveBaseline(graph)
  const components = new Set<string>()
  for (const id of changes.touched) {
    if (!componentEditAffectsInstances(graph, baseline, id)) continue
    for (const component of enclosingComponents(graph, baseline, id)) {
      const guid = byNode.get(component.id)
      if (guid) components.add(guid)
    }
  }
  // A main component deleted since it loaded: pages not loaded yet may hold instances of it, and
  // loading them builds it again on the internal page, as Figma keeps it for them.
  for (const [sourceId, layerId] of readerCheckpoint(graph)?.componentIds ?? []) {
    if (!graph.nodes.has(layerId)) components.add(sourceId)
  }
  return [...components]
}

/**
 * Instances on pages not loaded yet still carry the overrides and sizes derived from their
 * components as saved. Loading those pages lets the edits reach them, and their records follow.
 * Prefers the population worker when active so page decoding stays off the main thread.
 */
export async function loadComponentUsePages(
  graph: SceneGraph,
  archive: FigArchiveAccess,
  changes: ArchiveChangeSummary,
  archived: ArchiveRecordOwners
): Promise<boolean> {
  const components = editedComponents(graph, changes, archived.byNode)
  if (components.length === 0) return false
  let loaded = false
  for (const pageGuid of await archive.componentPages(components)) {
    const pageId = archived.byGuid.get(pageGuid)
    if (!pageId) continue
    loaded = (await populatePendingFigPage(graph, pageId)) || loaded
  }
  return loaded
}
