import { isEqual } from 'es-toolkit/predicate'

import { lowSessionLocalId, variantSavedCopyMaxLocalId } from '@open-pencil/fig/node-change'
import type { ComponentPropertyDefinition, SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import { readBehaviour } from '@open-pencil/scene-graph/behaviours'
import { isSharedEmpty } from '@open-pencil/scene-graph/node-defaults'

import type { ArchiveBaseline } from '#core/kiwi/fig/session/archive/changes'

/** What one pass over `graph.nodes` gathers for `prepareFigExport`. */
export interface GraphExportScan {
  sourceOwners: Map<string, string>
  propertyIds: Set<string>
  componentPropertyDefinitionsById: Map<string, ComponentPropertyDefinition>
  maxNodeLocalId: number
  behaviourNodeIds: string[]
}

/** Collect every component property ID referenced or defined on `node` into `propertyIds`. */
export function collectNodePropertyIds(
  node: SceneNode,
  propertyIds: Set<string>,
  definitionsById?: Map<string, ComponentPropertyDefinition>
): void {
  if (node.componentPropertyDefinitions.length > 0) {
    for (const definition of node.componentPropertyDefinitions) {
      propertyIds.add(definition.id)
      if (definitionsById && !definitionsById.has(definition.id)) {
        definitionsById.set(definition.id, definition)
      }
    }
  }
  if (node.componentPropertyReferences.length > 0) {
    for (const reference of node.componentPropertyReferences) {
      propertyIds.add(reference.propertyId)
    }
  }
  if (!isSharedEmpty(node.componentPropertyAssignments)) {
    for (const propertyId of Object.keys(node.componentPropertyAssignments)) {
      propertyIds.add(propertyId)
    }
  }
  if (node.variantPropSpecs.length > 0) {
    for (const spec of node.variantPropSpecs) {
      propertyIds.add(spec.propDefId)
    }
  }
}

/** Single-pass graph scan replacing five separate scans over `graph.nodes`. */
export function scanGraphForExport(graph: SceneGraph): GraphExportScan {
  const sourceOwners = new Map<string, string>()
  const propertyIds = new Set<string>()
  const componentPropertyDefinitionsById = new Map<string, ComponentPropertyDefinition>()
  const behaviourNodeIds: string[] = []
  let maxNodeLocalId = 0

  for (const node of graph.nodes.values()) {
    const sourceId = node.source.id
    if (sourceId) {
      sourceOwners.set(sourceId, node.id)
      const local = lowSessionLocalId(sourceId)
      if (local > maxNodeLocalId) maxNodeLocalId = local
    } else {
      const local = lowSessionLocalId(node.id)
      if (local > maxNodeLocalId) maxNodeLocalId = local
    }

    collectNodePropertyIds(node, propertyIds, componentPropertyDefinitionsById)

    if (node.pluginData.length > 0 && readBehaviour(node)) {
      behaviourNodeIds.push(node.id)
    }
    if (node.type === 'COMPONENT') {
      const copyLocal = variantSavedCopyMaxLocalId(graph, node)
      if (copyLocal > maxNodeLocalId) maxNodeLocalId = copyLocal
    }
  }

  return {
    sourceOwners,
    propertyIds,
    componentPropertyDefinitionsById,
    maxNodeLocalId,
    behaviourNodeIds
  }
}

function createdNodeAffectsScan(source: SceneGraph, node: SceneNode, nextLocalId: number): boolean {
  return Boolean(
    node.source.id ||
    node.componentPropertyDefinitions.length > 0 ||
    node.componentPropertyReferences.length > 0 ||
    !isSharedEmpty(node.componentPropertyAssignments) ||
    node.variantPropSpecs.length > 0 ||
    (node.pluginData.length > 0 && readBehaviour(node) !== null) ||
    lowSessionLocalId(node.id) >= nextLocalId ||
    (node.type === 'COMPONENT' && variantSavedCopyMaxLocalId(source, node) >= nextLocalId)
  )
}

function sameField<T>(before: T, after: T): boolean {
  return before === after || isEqual(before, after)
}

function editedNodeAffectsScan(before: SceneNode, after: SceneNode | undefined): boolean {
  if (!after || before.source.id !== after.source.id) return true
  if (
    !sameField(before.componentPropertyDefinitions, after.componentPropertyDefinitions) ||
    !sameField(before.componentPropertyReferences, after.componentPropertyReferences) ||
    !sameField(before.componentPropertyAssignments, after.componentPropertyAssignments) ||
    !sameField(before.variantPropSpecs, after.variantPropSpecs)
  ) {
    return true
  }
  if (
    before.pluginData !== after.pluginData &&
    (readBehaviour(before) !== null || readBehaviour(after) !== null)
  ) {
    return true
  }
  if (before.type !== 'COMPONENT' && after.type !== 'COMPONENT') return false
  return (
    before.parentId !== after.parentId ||
    !sameField(
      before.source.fig.rawNodeFields.componentPropDefs,
      after.source.fig.rawNodeFields.componentPropDefs
    )
  )
}

/**
 * Whether `baseline` changed any field that `scanGraphForExport` collects. Kept beside
 * `scanGraphForExport` so every scanned field stays in one module.
 */
export function hasExportScanDelta(
  source: SceneGraph,
  baseline: ArchiveBaseline,
  nextLocalId: number
): boolean {
  for (const id of baseline.created) {
    const node = source.nodes.get(id)
    if (node && createdNodeAffectsScan(source, node, nextLocalId)) return true
  }
  for (const [id, before] of baseline.before) {
    if (editedNodeAffectsScan(before, source.nodes.get(id))) return true
  }
  return false
}
