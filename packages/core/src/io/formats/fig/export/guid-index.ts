import { parseGuidOrNull } from '@open-pencil/fig/node-change'
import { guidToString, stringToGuid } from '@open-pencil/kiwi/fig/guid'
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import type { GUID } from '@open-pencil/scene-graph/primitives'

/** Minimal membership check for claimed GUID strings (satisfied by `ReadonlySet` and `ReadonlyMap`). */
export type GuidLookup = Pick<ReadonlySet<string>, 'has'>

/** Bidirectional map between an archive's record GUIDs and the layers they became. */
export interface ArchiveRecordOwners {
  byGuid: ReadonlyMap<string, string>
  byNode: ReadonlyMap<string, string>
}

/**
 * The GUID a layer without a `source.id` is saved under: its graph ID, which has Figma's
 * `sessionID:localID` shape and never changes, so later saves keep it. A layer opened from a
 * file has its record's GUID as its ID, so it keeps that record even when something, such as a
 * room's copy of it, cleared its `source.id`. Another layer that keeps the GUID as its
 * `source.id`, and GUIDs already written, win over it.
 */
export function ownGuid(
  id: string,
  sourceOwners: ReadonlyMap<string, string>,
  assignedGuidValues: ReadonlySet<string>
): GUID | null {
  const guid = parseGuidOrNull(id)
  if (!guid) return null
  const key = guidToString(guid)
  const owner = sourceOwners.get(key)
  return (owner !== undefined && owner !== id) || assignedGuidValues.has(key) ? null : guid
}

/**
 * Whether a layer was opened from a file. A style keeps an ID of its own in `source.id`, which
 * only names a saved record when it spells a GUID; one made by token import or paste does not.
 */
function savedFromFile(node: SceneNode): boolean {
  if (!node.source.id) return false
  return node.sharedStyleType === null || parseGuidOrNull(node.source.id) !== null
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set()
const cachedArchiveIdSets = new WeakMap<readonly string[], ReadonlySet<string>>()

/** Cached `Set` view of an archive's record ID list so saves never rebuild it repeatedly. */
export function archiveRecordIdSet(ids: readonly string[] | undefined): ReadonlySet<string> {
  if (!ids || ids.length === 0) return EMPTY_ID_SET
  let set = cachedArchiveIdSets.get(ids)
  if (!set) {
    set = new Set(ids)
    cachedArchiveIdSets.set(ids, set)
  }
  return set
}

/**
 * Reverse lookup for `recordOwners` preserving first-entry-wins semantics when mapping `nodeId`
 * back to its archive record GUID.
 */
function invertRecordOwners(recordOwners: ReadonlyMap<string, string>): Map<string, string> {
  const byNode = new Map<string, string>()
  for (const [guid, nodeId] of recordOwners) {
    if (!byNode.has(nodeId)) byNode.set(nodeId, guid)
  }
  return byNode
}

/** Build a bidirectional `ArchiveRecordOwners` pair from a `guid -> nodeId` map. */
export function createRecordOwners(byGuid: ReadonlyMap<string, string>): ArchiveRecordOwners {
  return { byGuid, byNode: invertRecordOwners(byGuid) }
}

/**
 * Collision set backed lazily by `recordOwners` so saving a few records never copies tens of
 * thousands of untouched archive GUIDs upfront. Iterating or reading `size` materializes the
 * remaining backed entries so every `Set` operation stays consistent.
 */
export class LazyAssignedGuidSet extends Set<string> {
  private graph: SceneGraph | undefined
  private owners: ArchiveRecordOwners | undefined
  private claimedNodes: ReadonlySet<string> | undefined

  bindRecordOwners(
    graph: SceneGraph,
    owners: ArchiveRecordOwners,
    claimedNodes: ReadonlySet<string>
  ): void {
    this.graph = graph
    this.owners = owners
    this.claimedNodes = claimedNodes
  }

  private ownsActiveGuid(value: string): boolean {
    if (!this.owners || !this.graph) return false
    const nodeId = this.owners.byGuid.get(value)
    if (nodeId === undefined || this.claimedNodes?.has(nodeId) || !this.graph.nodes.has(nodeId)) {
      return false
    }
    return this.owners.byNode.get(nodeId) === value
  }

  private materializeAll(): void {
    if (!this.owners || !this.graph) return
    for (const guid of this.owners.byGuid.keys()) {
      if (this.ownsActiveGuid(guid)) super.add(guid)
    }
    this.owners = undefined
    this.claimedNodes = undefined
  }

  override has(value: string): boolean {
    return super.has(value) || this.ownsActiveGuid(value)
  }

  override get size(): number {
    this.materializeAll()
    return super.size
  }

  override delete(value: string): boolean {
    this.materializeAll()
    return super.delete(value)
  }

  override clear(): void {
    this.owners = undefined
    this.claimedNodes = undefined
    super.clear()
  }

  override values(): SetIterator<string> {
    this.materializeAll()
    return super.values()
  }

  override keys(): SetIterator<string> {
    this.materializeAll()
    return super.keys()
  }

  override entries(): SetIterator<[string, string]> {
    this.materializeAll()
    return super.entries()
  }

  override [Symbol.iterator](): SetIterator<string> {
    this.materializeAll()
    return super[Symbol.iterator]()
  }

  override forEach(
    callbackfn: (value: string, value2: string, set: Set<string>) => void,
    thisArg?: unknown
  ): void {
    for (const value of this.values()) callbackfn.call(thisArg, value, value, this)
  }
}

/**
 * `nodeId -> GUID` map that resolves archive record owners and own-ID GUIDs on first lookup
 * instead of eagerly allocating entries for hundreds of thousands of unserialized layers.
 * Iterating or reading `size` materializes remaining entries so every `Map` operation stays
 * consistent.
 */
export class LazyNodeGuidMap extends Map<string, GUID> {
  private graph: SceneGraph | undefined
  private recordOwnersByNode: ReadonlyMap<string, string> | undefined
  private sourceOwners: ReadonlyMap<string, string> | undefined
  private assignedGuidValues: Set<string> | undefined
  private resolveOwnGuids = false

  bindRecordOwners(graph: SceneGraph, recordOwnersByNode: ReadonlyMap<string, string>): void {
    this.graph = graph
    this.recordOwnersByNode = recordOwnersByNode
  }

  enableOwnGuids(
    graph: SceneGraph,
    sourceOwners: ReadonlyMap<string, string>,
    assignedGuidValues: Set<string>
  ): void {
    this.graph = graph
    this.sourceOwners = sourceOwners
    this.assignedGuidValues = assignedGuidValues
    this.resolveOwnGuids = true
  }

  private resolveOwnGuid(node: SceneNode): GUID | undefined {
    if (
      !this.graph ||
      !this.resolveOwnGuids ||
      !this.sourceOwners ||
      !this.assignedGuidValues ||
      node.id === this.graph.rootId ||
      savedFromFile(node)
    ) {
      return undefined
    }
    const guid = ownGuid(node.id, this.sourceOwners, this.assignedGuidValues)
    if (!guid) return undefined
    super.set(node.id, guid)
    this.assignedGuidValues.add(guidToString(guid))
    return guid
  }

  private materializeAll(): void {
    if (!this.graph || (!this.recordOwnersByNode && !this.resolveOwnGuids)) return
    if (this.recordOwnersByNode) {
      for (const [nodeId, guid] of this.recordOwnersByNode) {
        if (!super.has(nodeId) && this.graph.nodes.has(nodeId)) {
          super.set(nodeId, stringToGuid(guid))
        }
      }
      this.recordOwnersByNode = undefined
    }
    if (this.resolveOwnGuids) {
      for (const node of this.graph.nodes.values()) {
        if (!super.has(node.id)) this.resolveOwnGuid(node)
      }
      this.resolveOwnGuids = false
      this.sourceOwners = undefined
      this.assignedGuidValues = undefined
    }
  }

  override get(nodeId: string): GUID | undefined {
    const existing = super.get(nodeId)
    if (existing) return existing
    if (!this.graph) return undefined
    const node = this.graph.nodes.get(nodeId)
    if (!node) return undefined
    const recordGuid = this.recordOwnersByNode?.get(nodeId)
    if (recordGuid !== undefined) {
      const parsed = stringToGuid(recordGuid)
      super.set(nodeId, parsed)
      return parsed
    }
    return this.resolveOwnGuid(node)
  }

  override has(nodeId: string): boolean {
    return this.get(nodeId) !== undefined
  }

  override get size(): number {
    this.materializeAll()
    return super.size
  }

  override delete(nodeId: string): boolean {
    this.materializeAll()
    return super.delete(nodeId)
  }

  override clear(): void {
    this.recordOwnersByNode = undefined
    this.sourceOwners = undefined
    this.assignedGuidValues = undefined
    this.resolveOwnGuids = false
    super.clear()
  }

  override entries(): MapIterator<[string, GUID]> {
    this.materializeAll()
    return super.entries()
  }

  override keys(): MapIterator<string> {
    this.materializeAll()
    return super.keys()
  }

  override values(): MapIterator<GUID> {
    this.materializeAll()
    return super.values()
  }

  override [Symbol.iterator](): MapIterator<[string, GUID]> {
    this.materializeAll()
    return super[Symbol.iterator]()
  }

  override forEach(
    callbackfn: (value: GUID, key: string, map: Map<string, GUID>) => void,
    thisArg?: unknown
  ): void {
    for (const [key, value] of this.entries()) callbackfn.call(thisArg, value, key, this)
  }
}
