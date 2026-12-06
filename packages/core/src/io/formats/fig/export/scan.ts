import { isEqual } from 'es-toolkit/predicate'

import { readEffectiveFigmaRawField } from '@open-pencil/fig'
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

/** Highest low-session local ID claimed by `node` (its source/own ID or variant property copies). */
export function nodeMaxLocalId(graph: SceneGraph, node: SceneNode): number {
  const local = lowSessionLocalId(node.source.id || node.id)
  if (node.type !== 'COMPONENT') return local
  return Math.max(local, variantSavedCopyMaxLocalId(graph, node))
}

/** Single-pass graph scan replacing five separate scans over `graph.nodes`. */
export function scanGraphForExport(graph: SceneGraph): GraphExportScan {
  const sourceOwners = new Map<string, string>()
  const propertyIds = new Set<string>()
  const componentPropertyDefinitionsById = new Map<string, ComponentPropertyDefinition>()
  const behaviourNodeIds: string[] = []
  let maxNodeLocalId = 0

  for (const node of graph.nodes.values()) {
    if (node.source.id) sourceOwners.set(node.source.id, node.id)
    const local = nodeMaxLocalId(graph, node)
    if (local > maxNodeLocalId) maxNodeLocalId = local

    collectNodePropertyIds(node, propertyIds, componentPropertyDefinitionsById)

    if (node.pluginData.length > 0 && readBehaviour(node)) {
      behaviourNodeIds.push(node.id)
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

function editedNodeAffectsScan(before: SceneNode, after: SceneNode | undefined): boolean {
  if (!after || before.source.id !== after.source.id || before.type !== after.type) return true
  if (
    !isEqual(before.componentPropertyDefinitions, after.componentPropertyDefinitions) ||
    !isEqual(before.componentPropertyReferences, after.componentPropertyReferences) ||
    !isEqual(before.componentPropertyAssignments, after.componentPropertyAssignments) ||
    !isEqual(before.variantPropSpecs, after.variantPropSpecs)
  ) {
    return true
  }
  if (
    before.pluginData !== after.pluginData &&
    (readBehaviour(before) !== null || readBehaviour(after) !== null)
  ) {
    return true
  }
  if (before.type !== 'COMPONENT') return false
  return (
    before.parentId !== after.parentId ||
    !isEqual(
      readEffectiveFigmaRawField(before, 'componentPropDefs'),
      readEffectiveFigmaRawField(after, 'componentPropDefs')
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
