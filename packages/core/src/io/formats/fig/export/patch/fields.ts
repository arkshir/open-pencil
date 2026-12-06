import { uniq } from 'es-toolkit/array'
import { isEqual } from 'es-toolkit/predicate'

import {
  entryPathKey,
  type FigArchiveRecordInfo,
  type FigEntryListPatch,
  type FigRecordFieldPatch
} from '@open-pencil/fig'
import { derivedSymbolDataOf, symbolDataOf } from '@open-pencil/fig/instance-overrides'
import type {
  FigBlobTable,
  FigNodeChangeExportRuntime,
  SceneNodeExportCache
} from '@open-pencil/fig/node-change'
import type { GUID } from '@open-pencil/kiwi/fig'
import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import { guidToString } from '@open-pencil/kiwi/fig/guid'
import { SceneGraph, type SceneNode } from '@open-pencil/scene-graph'

import {
  archiveRecordIdSet,
  type ArchiveRecordOwners
} from '#core/io/formats/fig/export/guid-index'
import { hasExportScanDelta } from '#core/io/formats/fig/export/scan'
import { prepareFigExport, type FigExportSetup } from '#core/io/formats/fig/export/setup'
import { archiveBaseline, type ArchiveBaseline } from '#core/kiwi/fig/session/archive/changes'

/** Writes the records of these layers, as the patch writes the document's. */
export type RecordWriter = (
  graph: SceneGraph,
  setup: FigExportSetup,
  records: ReadonlySet<string>
) => NodeChange[] | null

const VARIABLE_TYPES = new Set(['VARIABLE', 'VARIABLE_SET'])

/**
 * Read-only overlay over a base `Map`, applying `overrides` and hiding `deleted` keys without
 * copying untouched entries. Used to project the archive's baseline graph in O(edits).
 */
class OverlayMap<K, V> extends Map<K, V> {
  constructor(
    private readonly base: ReadonlyMap<K, V>,
    private readonly overrides: ReadonlyMap<K, V>,
    private readonly deleted: ReadonlySet<K>
  ) {
    super()
  }

  override get size(): number {
    let count = this.base.size
    for (const key of this.deleted) {
      if (this.base.has(key) && !this.overrides.has(key)) count--
    }
    for (const key of this.overrides.keys()) {
      if (!this.base.has(key)) count++
    }
    return count
  }

  override has(key: K): boolean {
    if (this.overrides.has(key)) return true
    if (this.deleted.has(key)) return false
    return this.base.has(key)
  }

  override get(key: K): V | undefined {
    const override = this.overrides.get(key)
    if (override !== undefined || this.overrides.has(key)) return override
    if (this.deleted.has(key)) return undefined
    return this.base.get(key)
  }

  override *entries(): MapIterator<[K, V]> {
    for (const [key, value] of this.base) {
      if (this.overrides.has(key) || this.deleted.has(key)) continue
      yield [key, value]
    }
    for (const entry of this.overrides) {
      yield entry
    }
  }

  override *keys(): MapIterator<K> {
    for (const [key] of this.entries()) yield key
  }

  override *values(): MapIterator<V> {
    for (const [, value] of this.entries()) yield value
  }

  override [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries()
  }

  override forEach(
    callbackfn: (value: V, key: K, map: Map<K, V>) => void,
    thisArg?: unknown
  ): void {
    for (const [key, value] of this.entries()) {
      callbackfn.call(thisArg, value, key, this)
    }
  }

  override set(): this {
    throw new Error('OverlayMap is read-only')
  }

  override delete(): boolean {
    throw new Error('OverlayMap is read-only')
  }

  override clear(): void {
    throw new Error('OverlayMap is read-only')
  }
}

function instanceComponentId(node: SceneNode | undefined): string | null {
  return node?.type === 'INSTANCE' && node.componentId ? node.componentId : null
}

function addInstanceDelta(
  map: Map<string, Set<string>>,
  componentId: string,
  instanceId: string
): void {
  let set = map.get(componentId)
  if (!set) {
    set = new Set()
    map.set(componentId, set)
  }
  set.add(instanceId)
}

function collectInstanceDeltas(source: SceneGraph, baseline: ArchiveBaseline) {
  const removed = new Map<string, Set<string>>()
  const added = new Map<string, Set<string>>()
  for (const id of baseline.created) {
    if (baseline.before.has(id)) continue
    const componentId = instanceComponentId(source.nodes.get(id))
    if (componentId) addInstanceDelta(removed, componentId, id)
  }
  for (const [id, before] of baseline.before) {
    const currentComponent = instanceComponentId(source.nodes.get(id))
    const previousComponent = instanceComponentId(before)
    if (currentComponent === previousComponent) continue
    if (currentComponent) addInstanceDelta(removed, currentComponent, id)
    if (previousComponent) addInstanceDelta(added, previousComponent, id)
  }
  return { removed, added }
}

/**
 * Incremental `instanceIndex` view for `archivedGraph`: shares `source.instanceIndex` directly
 * when no edited or created layer changed instance membership, and overlays only affected
 * component keys otherwise.
 */
function archivedInstanceIndex(
  source: SceneGraph,
  baseline: ArchiveBaseline
): Map<string, Set<string>> {
  const { removed, added } = collectInstanceDeltas(source, baseline)
  if (removed.size === 0 && added.size === 0) return source.instanceIndex

  const overrides = new Map<string, Set<string>>()
  const deleted = new Set<string>()
  const affected = new Set([...removed.keys(), ...added.keys()])
  for (const componentId of affected) {
    const next = new Set(source.instanceIndex.get(componentId))
    for (const id of removed.get(componentId) ?? []) next.delete(id)
    for (const id of added.get(componentId) ?? []) next.add(id)
    if (next.size > 0) overrides.set(componentId, next)
    else deleted.add(componentId)
  }
  return new OverlayMap(source.instanceIndex, overrides, deleted)
}

/**
 * The document as the archive holds it, for the pages that have loaded: a read-only overlay with
 * the layers edits changed as they were, without the layers added since, and with the variables
 * and settings it opened with. Untouched layers stay shared with `source` without cloning.
 */
function archivedGraph(
  source: SceneGraph,
  baseline: ArchiveBaseline,
  styleDelta: boolean
): SceneGraph {
  const graph = new SceneGraph()
  graph.rootId = source.rootId
  graph.nodes = new OverlayMap<string, SceneNode>(source.nodes, baseline.before, baseline.created)
  graph.images = source.images
  graph.instanceIndex = archivedInstanceIndex(source, baseline)
  graph.connectorIds = source.connectorIds
  graph.variables = new Map(baseline.variables)
  graph.variableCollections = new Map(baseline.collections)
  graph.figKiwiVersion = source.figKiwiVersion
  graph.figSchemaDeflated = source.figSchemaDeflated
  // The document record compares with the settings the archive saved, as the layers do.
  graph.documentColorSpace = baseline.settings.colorSpace
  graph.documentKind = baseline.settings.kind
  graph.enabledLibraries = new Map(baseline.settings.libraries)
  if (!styleDelta) graph.sharedStyleIndex.seedFrom(source.sharedStyleIndex)
  return graph
}

/** Whether `baseline` created, deleted, or modified any shared style layer. */
export function hasSharedStyleDelta(source: SceneGraph, baseline: ArchiveBaseline): boolean {
  for (const id of baseline.created) {
    if (source.nodes.get(id)?.sharedStyleType) return true
  }
  for (const [id, before] of baseline.before) {
    if (before.sharedStyleType || source.nodes.get(id)?.sharedStyleType) return true
  }
  return false
}

export interface NarrowFieldsInput {
  source: SceneGraph
  runtime: FigNodeChangeExportRuntime
  info: FigArchiveRecordInfo
  owners: ArchiveRecordOwners
  written: readonly NodeChange[]
  blobs: FigBlobTable
  liveSetup: FigExportSetup
  write: RecordWriter
}

/** The records the archived document writes, by GUID, for the records of these layers. */
async function baselineRecords(
  input: Omit<NarrowFieldsInput, 'written'>,
  guids: ReadonlySet<string>
): Promise<Map<string, NodeChange> | null> {
  const { source, runtime, info, owners, blobs, liveSetup, write } = input
  const baseline = archiveBaseline(source)
  if (!baseline) return null
  const styleDelta = hasSharedStyleDelta(source, baseline)
  const graph = archivedGraph(source, baseline, styleDelta)
  // A layer loaded after an edit has no state before it to compare with, so it is written whole.
  const ids = new Set(
    [...guids].flatMap((guid) => {
      const id = owners.byGuid.get(guid)
      return id && graph.nodes.has(id) && !baseline.loadedAfterEdits.has(id) ? [id] : []
    })
  )
  // Reuse the live graph's static style maps when no style layer changed, keeping `resolvedNodes`
  // separate so baseline variable values resolve against the archived variables and modes.
  const exportCache: SceneNodeExportCache = styleDelta
    ? {}
    : {
        styleReferences: liveSetup.exportCache.styleReferences,
        styleNodeIds: liveSetup.exportCache.styleNodeIds,
        textStyles: liveSetup.exportCache.textStyles
      }
  const setup = await prepareFigExport(graph, runtime, {
    nextLocalId: info.nextLocalId,
    blobs,
    recordOwners: owners,
    archiveRecordIds: info.recordIds,
    scopedRecordIds: ids,
    scan: hasExportScanDelta(source, baseline, info.nextLocalId) ? undefined : liveSetup.scan,
    exportCache
  })
  const records = write(graph, setup, ids)
  if (!records) return null
  return new Map(
    records.flatMap((record) => (record.guid ? [[guidToString(record.guid), record]] : []))
  )
}

interface PathEntry {
  guidPath?: { guids?: GUID[] }
}

/**
 * What changed between two lists of entries addressed by layer path, or undefined when nothing
 * did. A list naming one path twice cannot be matched entry by entry, which `null` reports.
 */
function entryListPatch(
  before: readonly PathEntry[],
  after: readonly PathEntry[]
): FigEntryListPatch | null | undefined {
  const saved = new Map(before.map((entry) => [entryPathKey(entry.guidPath?.guids), entry]))
  const current = new Map(after.map((entry) => [entryPathKey(entry.guidPath?.guids), entry]))
  if (saved.size !== before.length || current.size !== after.length) return null
  const entries: FigEntryListPatch['entries'] = []
  for (const [key, entry] of current) {
    const { guidPath, ...fields } = entry as PathEntry & Record<string, unknown>
    const previous = saved.get(key) as (PathEntry & Record<string, unknown>) | undefined
    const set = Object.fromEntries(
      Object.entries(fields).filter(([field, value]) => !isEqual(previous?.[field], value))
    )
    const unset = previous
      ? Object.keys(previous).filter((field) => field !== 'guidPath' && !(field in fields))
      : []
    if (Object.keys(set).length > 0 || unset.length > 0)
      entries.push({ path: guidPath?.guids ?? [], set, unset })
  }
  const removed = [...saved].flatMap(([key, entry]) =>
    current.has(key) ? [] : [entry.guidPath?.guids ?? []]
  )
  return entries.length > 0 || removed.length > 0 ? { entries, removed } : undefined
}

/**
 * Whether `field` is one of an instance's lists addressed by layer path, compared entry by
 * entry into `patch`. A list that cannot be, or overrides whose component changed, are not.
 */
function patchEntryList(
  field: string,
  saved: NodeChange,
  record: NodeChange,
  patch: FigRecordFieldPatch
): boolean {
  if (field === 'symbolData') {
    const before = symbolDataOf(saved)
    const after = symbolDataOf(record)
    if (!before || !after) return false
    const { symbolOverrides: savedOverrides = [], ...savedRest } = before
    const { symbolOverrides: overrides = [], ...rest } = after
    if (!isEqual(savedRest, rest)) return false
    const changed = entryListPatch(savedOverrides, overrides)
    if (changed === null) return false
    if (changed) patch.symbolOverrides = changed
    return true
  }
  if (field === 'derivedSymbolData' && saved.derivedSymbolData && record.derivedSymbolData) {
    const changed = entryListPatch(derivedSymbolDataOf(saved), derivedSymbolDataOf(record))
    if (changed === null) return false
    if (changed) patch.derivedSymbolData = changed
    return true
  }
  return false
}

/**
 * The fields of `record` that differ from the `saved` one, or null when none does. An
 * instance's overrides and derived values are compared entry by entry, so an edit to one layer
 * leaves the entries of the others as the archive saved them.
 */
function changedFields(saved: NodeChange, record: NodeChange): FigRecordFieldPatch | null {
  if (!record.guid) return null
  const set: Partial<NodeChange> = {}
  const unset: string[] = []
  const patch: FigRecordFieldPatch = { guid: record.guid, set, unset }
  for (const field of uniq([...Object.keys(saved), ...Object.keys(record)])) {
    if (!(field in record)) unset.push(field)
    else if (isEqual(saved[field], record[field])) continue
    else if (!patchEntryList(field, saved, record, patch))
      Object.assign(set, { [field]: record[field] })
  }
  const changed =
    Object.keys(set).length > 0 ||
    unset.length > 0 ||
    patch.symbolOverrides ||
    patch.derivedSymbolData
  return changed ? patch : null
}

/**
 * Narrow written records the archive holds to the fields the edits changed in them. Each is
 * compared with the record the document as the archive holds it writes, so a field differs only
 * where the document does, and the rest of the record, fields OpenPencil does not model among
 * them, stays as the archive saved it. A record whose untouched copy is unavailable is written
 * whole, as before.
 *
 * Both writes add to `blobs`, so geometry with the same bytes has the same index in each and
 * compares equal, whatever order the writes made it in.
 */
export async function narrowToChangedFields(
  input: NarrowFieldsInput
): Promise<{ records: NodeChange[]; fields: FigRecordFieldPatch[] }> {
  const { info, written } = input
  const archived = archiveRecordIdSet(info.recordIds)
  const guids = new Set(
    written.flatMap((record) => {
      const id = record.guid ? guidToString(record.guid) : null
      return id && archived.has(id) ? [id] : []
    })
  )
  const baseline = guids.size > 0 ? await baselineRecords(input, guids) : null
  const records: NodeChange[] = []
  const fields: FigRecordFieldPatch[] = []
  for (const record of written) {
    const id = record.guid ? guidToString(record.guid) : null
    const saved = id ? baseline?.get(id) : undefined
    if (!saved || !record.guid) {
      records.push(record)
      continue
    }
    const changed = changedFields(saved, record)
    if (changed) fields.push(changed)
    // A variable the patch leaves out is dropped when variables are replaced, so it stays listed.
    else if (record.type && VARIABLE_TYPES.has(record.type))
      fields.push({ guid: record.guid, set: {}, unset: [] })
  }
  return { records, fields }
}
