import { compact, uniq, uniqBy, xor } from 'es-toolkit/array'
import { omit } from 'es-toolkit/object'
import { isEqual } from 'es-toolkit/predicate'

import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import { isGeneratedFrame } from '@open-pencil/scene-graph/generated'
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
const COMPONENT_ROOT_NEUTRAL_FIELDS: ReadonlySet<keyof SceneNode> = new Set<keyof SceneNode>([
  'expanded',
  'symbolDescription'
])

/**
 * Non-root descendant fields inside a component whose edit never alters any instance's saved
 * `.fig` record (`derivedSymbolData` or `symbolOverrides`): each serializes independently with
 * no cross-field coupling, layout and outlines never depend on them, and archived instances
 * either inherit them from the component layer's own record or already carry their own protected
 * override claim (including `fillPaints` claims for fill variable bindings). An instance whose
 * fill binding was newly added in the current session is already in `changes.touched`.
 *
 * Fields intentionally excluded:
 * - `strokes`, `effects`, individual corner radii (`independentCorners` / per-corner radii couple
 *   through `anyIndividual || independentCorners`), `STYLE_LINK_FIELDS`, geometry, layout, text,
 *   outlines, visibility, `clipsContent`, `boundVariables`, `variableModes`, component property
 *   fields, and `pluginData`
 */
const DESCENDANT_INSTANCE_NEUTRAL_FIELDS: ReadonlySet<keyof SceneNode> = new Set<keyof SceneNode>([
  'name',
  'fills',
  'opacity',
  'blendMode',
  'locked',
  'expanded',
  'exportSettings',
  'cornerRadius',
  'cornerSmoothing',
  'layoutGrids',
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
  for (let current: SceneNode | undefined = before; current && !seen.has(current.id);) {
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
function enclosingComponents(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  id: string
): SceneNode[] {
  const current = enclosingComponent(graph, id)
  const prior = findBeforeAncestor(graph, baseline, id, (node) => node.type === 'COMPONENT')
  return uniqBy(
    compact([current, prior ? (graph.getNode(prior.id) ?? prior) : undefined]),
    (node) => node.id
  )
}

function componentSetOf(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  node: SceneNode | undefined
): string | undefined {
  if (!node) return undefined
  if (node.type === 'COMPONENT_SET') return node.id
  if (
    node.type === 'COMPONENT' &&
    node.parentId &&
    node.componentPropertyDefinitions.some((definition) => definition.type !== 'VARIANT')
  ) {
    const parent = graph.getNode(node.parentId) ?? baseline?.before.get(node.parentId)
    if (parent?.type === 'COMPONENT_SET') return parent.id
  }
  return undefined
}

/** Component sets whose variants must be rewritten or rechecked because `id` changed. */
export function affectedComponentSets(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  id: string
): string[] {
  return uniq(
    compact([
      componentSetOf(graph, baseline, graph.getNode(id)),
      componentSetOf(graph, baseline, baseline?.before.get(id))
    ])
  )
}

/**
 * Every component definition `id` can affect: its current and pre-edit enclosing components, plus
 * every variant component of a `COMPONENT_SET` when `id` is that set or a variant defining set
 * properties.
 */
export function affectedComponents(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  id: string
): SceneNode[] {
  const byId = new Map<string, SceneNode>()
  for (const component of enclosingComponents(graph, baseline, id))
    byId.set(component.id, component)
  for (const setId of affectedComponentSets(graph, baseline, id)) {
    for (const child of graph.getChildren(setId)) {
      if (child.type === 'COMPONENT') byId.set(child.id, child)
    }
    for (const childId of baseline?.before.get(setId)?.childIds ?? []) {
      const child = graph.getNode(childId) ?? baseline?.before.get(childId)
      if (child?.type === 'COMPONENT') byId.set(child.id, child)
    }
  }
  return [...byId.values()]
}

/**
 * Whether `node` is a nested instance or generated frame, sits inside one, or sits inside a
 * component slot. Nested-instance overrides serialize their values into enclosing instances'
 * `symbolOverrides`, and generated frames bundle sublayers onto one record, so edits in those
 * subtrees must always propagate to instances.
 */
function inProtectedComponentSubtree(graph: SceneGraph, node: SceneNode): boolean {
  const found = graph.closest(
    node.id,
    (current) =>
      current.type === 'INSTANCE' ||
      isGeneratedFrame(current) ||
      slotPropertyId(current) !== undefined ||
      current.type === 'COMPONENT' ||
      current.type === 'CANVAS'
  )
  return (
    found !== undefined &&
    (found.type === 'INSTANCE' || isGeneratedFrame(found) || slotPropertyId(found) !== undefined)
  )
}

function sourceChangeAffectsInstances(
  before: SceneNode['source'],
  after: SceneNode['source'],
  neutralFields: ReadonlySet<string>
): boolean {
  if (xor(before.editedFields, after.editedFields).some((field) => !neutralFields.has(field))) {
    return true
  }
  return !isEqual(omit(before, ['editedFields']), omit(after, ['editedFields']))
}

/**
 * Whether editing `id` inside a component or component set can alter any instance's saved `.fig`
 * record. Non-structural standalone visual edits on non-root descendants outside slots, nested
 * instances, and generated frames (and metadata-only edits on component / set roots) live solely
 * on that layer's own record, so instances need neither rewrite nor unloaded-page hydration.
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
  if (inProtectedComponentSubtree(graph, after)) return true
  const neutralFields =
    after.type === 'COMPONENT' || after.type === 'COMPONENT_SET'
      ? COMPONENT_ROOT_NEUTRAL_FIELDS
      : DESCENDANT_INSTANCE_NEUTRAL_FIELDS
  for (const key of Object.keys(after) as Array<keyof SceneNode>) {
    if (before[key] === after[key]) continue
    if (key === 'source') {
      if (sourceChangeAffectsInstances(before.source, after.source, neutralFields)) return true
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
    for (const component of affectedComponents(graph, baseline, id)) {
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
