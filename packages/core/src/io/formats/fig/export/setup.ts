import { figArchiveMetaJSON, type FigUnreadVariable } from '@open-pencil/fig'
import {
  applyVariableModes,
  exportCanvasGuides,
  FigBlobTable,
  figImageEntries,
  importCanvasGuides,
  lowSessionLocalId,
  parseGuidOrNull,
  type FigNodeChangeExportRuntime,
  type SceneNodeExportCache,
  makeCanvasNodeChange,
  makeDocumentNodeChange,
  savedPropertyCopyIds
} from '@open-pencil/fig/node-change'
import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import { guidToString, stringToGuid } from '@open-pencil/kiwi/fig/guid'
import type {
  ComponentPropertyDefinition,
  PluginDataEntry,
  SceneGraph
} from '@open-pencil/scene-graph'
import {
  mapTransitionVariables,
  readBehaviour,
  renameBehaviourProperties,
  withBehaviour
} from '@open-pencil/scene-graph/behaviours'
import { hasMotion } from '@open-pencil/scene-graph/motion'
import { orderKeyBetween, siblingOrderKeys } from '@open-pencil/scene-graph/order-keys'
import type { GUID } from '@open-pencil/scene-graph/primitives'
import { ownsSlotContent } from '@open-pencil/scene-graph/slots'

import { CANVAS_BG_COLOR } from '#core/constants'
import { getPageColor } from '#core/figma-api/page-backgrounds'
import { applyDocumentPluginData } from '#core/io/formats/fig/document-metadata'
import { documentThumbnailSubject, figThumbnailPageId } from '#core/io/formats/fig/thumbnail-page'
import { settleFontDigestMap } from '#core/kiwi/fig/node-change/font/digests'

import {
  archiveRecordIdSet,
  LazyAssignedGuidSet,
  LazyNodeGuidMap,
  ownGuid,
  type ArchiveRecordOwners
} from './guid-index'
import { collectNodePropertyIds, scanGraphForExport, type GraphExportScan } from './scan'
import { renderFigThumbnail, type FigThumbnailOptions } from './thumbnail'
import { assignVariableGuid, assignVariableGuids } from './variables'

export type KiwiNodeChange = NodeChange & Record<string, unknown>

export type FigExportPage = ReturnType<SceneGraph['getPages']>[number]

export interface CanvasExportEntry {
  page: FigExportPage
  canvasGuid: GUID
  canvasNc: KiwiNodeChange
}

/** The name Figma gives a file it was not told the name of. */
const UNTITLED_FILE_NAME = 'Untitled'

/** Highest low-session local ID across `extraIds`, variables, collections, and modes. */
function maxClaimedLocalId(
  graph: SceneGraph,
  initialMax: number,
  ...idGroups: Iterable<string>[]
): number {
  let last = initialMax
  const claim = (id: string) => {
    const local = lowSessionLocalId(id)
    if (local > last) last = local
  }
  for (const ids of idGroups) {
    for (const id of ids) claim(id)
  }
  for (const id of graph.variables.keys()) claim(id)
  for (const [collectionId, collection] of graph.variableCollections) {
    claim(collectionId)
    for (const mode of collection.modes) claim(mode.modeId)
  }
  return last
}

/**
 * The first local ID the counter can mint in sessions 0 and 1: past every reserved ID and every
 * ID that layers, collections, modes, variables (deleted ones too), component properties, and
 * variants' copies of their sets' properties are saved under.
 */
export function firstUnclaimedLocalId(graph: SceneGraph, reservedIds: Iterable<string>): number {
  let maxNodeLocalId = 0
  for (const node of graph.nodes.values()) {
    const local = lowSessionLocalId(node.source.id || node.id)
    if (local > maxNodeLocalId) maxNodeLocalId = local
  }
  return maxClaimedLocalId(graph, maxNodeLocalId, reservedIds, savedPropertyCopyIds(graph)) + 1
}

/** The GUIDs layers keep from the file they were read from, which variables must not take. */
export function layerSourceGuids(graph: SceneGraph): Set<string> {
  const guids = new Set<string>()
  for (const node of graph.nodes.values()) {
    if (node.source.id) guids.add(node.source.id)
  }
  return guids
}

export function collectComponentPropertyIds(graph: SceneGraph): string[] {
  const ids = new Set<string>()
  for (const node of graph.getAllNodes()) collectNodePropertyIds(node, ids)
  return [...ids]
}

/**
 * Writing into an archive, a property keeps the GUID it was read with, however large: the
 * records left as they were name it by that GUID. Otherwise a GUID past 31 bits, which Figma
 * drops from a paste, is replaced.
 */
function assignComponentPropertyGuids(
  propertyIds: Iterable<string>,
  localIdCounter: { value: number },
  propertyIdToGuid: Map<string, GUID>,
  assignedGuidValues: Set<string>,
  nodeSourceGuidValues: Pick<ReadonlySet<string>, 'has'>,
  intoArchive: boolean
): void {
  for (const propertyId of propertyIds) {
    const kept = intoArchive ? parseGuidOrNull(propertyId, { wholeParts: true }) : null
    if (kept && !assignedGuidValues.has(propertyId) && !nodeSourceGuidValues.has(propertyId)) {
      assignedGuidValues.add(propertyId)
      propertyIdToGuid.set(propertyId, kept)
      continue
    }
    const guid = assignVariableGuid(
      propertyId,
      localIdCounter,
      assignedGuidValues,
      nodeSourceGuidValues
    )
    propertyIdToGuid.set(propertyId, guid)
  }
}

/**
 * Behaviours bind component properties and, for a transition, variables by id, so they follow the
 * ids' new GUIDs. The renamed plugin data is written in place of the node's own; the document
 * keeps its ids.
 */
function renamedBehaviourPluginData(
  graph: SceneGraph,
  behaviourNodeIds: readonly string[],
  propertyIdToGuid: Map<string, GUID>,
  varIdToGuid: Map<string, GUID>
): Map<string, PluginDataEntry[]> {
  const renamed = new Map<string, PluginDataEntry[]>()
  if (behaviourNodeIds.length === 0) return renamed
  const renameBy = (guids: Map<string, GUID>) => (id: string) => {
    const guid = guids.get(id)
    return guid ? guidToString(guid) : id
  }
  const renameProperty = renameBy(propertyIdToGuid)
  const renameVariable = renameBy(varIdToGuid)
  for (const nodeId of behaviourNodeIds) {
    const node = graph.nodes.get(nodeId)
    if (!node) continue
    const behaviour = readBehaviour(node)
    if (!behaviour) continue
    const properties = renameBehaviourProperties(behaviour, renameProperty)
    renamed.set(node.id, withBehaviour(node, mapTransitionVariables(properties, renameVariable)))
  }
  return renamed
}

function applyImportedCanvasFields(page: FigExportPage, canvasNc: KiwiNodeChange): void {
  if ('backgroundColor' in page.source.fig.rawNodeFields) {
    canvasNc.backgroundColor = structuredClone(page.source.fig.rawNodeFields.backgroundColor)
  }
  if ('backgroundPaints' in page.source.fig.rawNodeFields) {
    canvasNc.backgroundPaints = structuredClone(
      page.source.fig.rawNodeFields.backgroundPaints
    ) as NodeChange['backgroundPaints']
  }
  if (!page.source.id) return
  if (!('pageType' in page.source.fig.rawNodeFields)) delete canvasNc.pageType
  if (page.guides.length > 0) {
    const normalized = exportCanvasGuides(page.guides)
    const raw = page.source.fig.rawNodeFields.guides
    canvasNc.guides =
      Array.isArray(raw) && JSON.stringify(importCanvasGuides(raw)) === JSON.stringify(page.guides)
        ? structuredClone(raw)
        : normalized
  }
  const strokeJoin = page.source.fig.rawNodeFields.strokeJoin
  if (typeof strokeJoin === 'string') canvasNc.strokeJoin = strokeJoin
  const strokeWeight = page.source.fig.rawNodeFields.strokeWeight
  if (typeof strokeWeight === 'number') canvasNc.strokeWeight = strokeWeight
}

function needsInternalCanvas(
  graph: SceneGraph,
  keepsUnreadRecords: boolean,
  scopedRecordIds?: ReadonlySet<string>
): boolean {
  if (graph.variableCollections.size > 0 || keepsUnreadRecords) return true
  if (scopedRecordIds) {
    for (const id of scopedRecordIds) {
      const node = graph.nodes.get(id)
      if (
        node &&
        (node.sharedStyleType !== null || ownsSlotContent(graph, node) || hasMotion(node))
      )
        return true
    }
    return false
  }
  for (const node of graph.nodes.values()) {
    if (node.sharedStyleType !== null || ownsSlotContent(graph, node) || hasMotion(node))
      return true
  }
  return false
}

function buildCanvasEntries(
  graph: SceneGraph,
  pages: FigExportPage[],
  docGuid: GUID,
  localIdCounter: { value: number },
  nodeIdToGuid: Map<string, GUID>,
  assignedGuidValues: Set<string>,
  sourceOwners: ReadonlyMap<string, string>,
  keepsUnreadRecords: boolean,
  scopedRecordIds?: ReadonlySet<string>
): { canvasEntries: CanvasExportEntry[]; internalCanvasGuid: GUID | null } {
  const canvasEntries: CanvasExportEntry[] = []
  let internalCanvasGuid: GUID | null = null
  // Pages keep the keys they were read with while those stay in order; a page added or moved
  // gets one between its neighbours', as Figma sorts pages by these keys.
  const orderKeys = siblingOrderKeys(pages.map((page) => page.source.orderKey))
  for (let p = 0; p < pages.length; p++) {
    const page = pages[p]
    const canvasGuid = (() => {
      if (!page.source.id) {
        return (
          ownGuid(page.id, sourceOwners, assignedGuidValues) ?? {
            sessionID: 0,
            localID: localIdCounter.value++
          }
        )
      }

      const importedGuid = stringToGuid(page.source.id)
      const key = `${importedGuid.sessionID}:${importedGuid.localID}`

      if (!assignedGuidValues.has(key)) return importedGuid

      return { sessionID: 0, localID: localIdCounter.value++ }
    })()
    // Advance counter past any source.id-derived GUID to prevent collisions
    // with subsequently generated variable/collection GUIDs.
    if (page.source.id && canvasGuid.sessionID === 0) {
      localIdCounter.value = Math.max(localIdCounter.value, canvasGuid.localID + 1)
    }
    nodeIdToGuid.set(page.id, canvasGuid)
    assignedGuidValues.add(`${canvasGuid.sessionID}:${canvasGuid.localID}`)
    if (page.internalOnly) internalCanvasGuid = canvasGuid

    const canvasNc = makeCanvasNodeChange(canvasGuid, docGuid, orderKeys[p], page.name, {
      backgroundOpacity: 1,
      backgroundColor: { ...CANVAS_BG_COLOR },
      backgroundEnabled: true
    })
    applyImportedCanvasFields(page, canvasNc)
    if (page.internalOnly) canvasNc.internalOnly = true
    canvasEntries.push({ page, canvasGuid, canvasNc })
  }

  if (
    internalCanvasGuid === null &&
    needsInternalCanvas(graph, keepsUnreadRecords, scopedRecordIds)
  ) {
    internalCanvasGuid = { sessionID: 0, localID: localIdCounter.value++ }
    assignedGuidValues.add(`${internalCanvasGuid.sessionID}:${internalCanvasGuid.localID}`)
    canvasEntries.push({
      page: { id: '', name: 'Internal Only Canvas', internalOnly: true } as FigExportPage,
      canvasGuid: internalCanvasGuid,
      canvasNc: makeCanvasNodeChange(
        internalCanvasGuid,
        docGuid,
        orderKeyBetween(orderKeys.at(-1) ?? null, null),
        'Internal Only Canvas',
        { internalOnly: true }
      )
    })
  }

  return { canvasEntries, internalCanvasGuid }
}

/** GUID maps, caches and canvases one write shares across every record it serializes. */
export interface FigExportSetup {
  graph: SceneGraph
  runtime: FigNodeChangeExportRuntime
  docGuid: GUID
  documentNc: KiwiNodeChange
  localIdCounter: { value: number }
  blobs: FigBlobTable
  pages: FigExportPage[]
  canvasEntries: CanvasExportEntry[]
  internalCanvasGuid: GUID | null
  nodeIdToGuid: Map<string, GUID>
  assignedGuidValues: Set<string>
  varIdToGuid: Map<string, GUID>
  modeIdToGuid: Map<string, GUID>
  propertyIdToGuid: Map<string, GUID>
  /** The GUID each variant's copy of a set property is written with, by variant and property. */
  propertyCopyGuids: Map<string, GUID>
  fontDigestMap: Map<string, Uint8Array>
  componentPropertyDefinitionsById: ReadonlyMap<string, ComponentPropertyDefinition>
  pluginDataOverrides: ReadonlyMap<string, PluginDataEntry[]>
  recordOwners?: ReadonlyMap<string, string>
  exportCache: SceneNodeExportCache
  scan: GraphExportScan
}

export interface FigExportSetupOptions {
  /** Saved identities on pages that may not be loaded; new variable IDs must not claim them. */
  archiveRecordIds?: readonly string[]
  /** The first local ID a new GUID may take, above every GUID the target archive holds. */
  nextLocalId?: number
  /**
   * The blobs the write adds to, after the target archive's so the indices of new blobs follow
   * theirs; writes that share it give the same bytes the same index.
   */
  blobs?: FigBlobTable
  /**
   * Bidirectional map between archive GUIDs and the layers they became; only the owning layer
   * writes the archive's record. Writing into an archive preserves new layers' numeric graph IDs
   * when unclaimed across all pages; incompatible or colliding IDs fall back to counter GUIDs
   * past the archive's reserved range.
   */
  recordOwners?: ArchiveRecordOwners
  /** Writing into an archive: the variables, collections and modes it holds keep their GUIDs. */
  archiveResourceIds?: ReadonlySet<string>
  /** Records the document never read, which the write keeps, so nothing new takes their GUIDs. */
  unreadVariables?: readonly FigUnreadVariable[]
  /** Leaves the document's comments out of its record. */
  withoutComments?: boolean
  /** When writing only a subset of records, scopes font and internal-canvas scans to them. */
  scopedRecordIds?: ReadonlySet<string>
  /** Precomputed graph scan to reuse when comparing an archived baseline with no scan delta. */
  scan?: GraphExportScan
  /** Pre-seeded serializer caches (e.g. shared style maps) reused across records. */
  exportCache?: SceneNodeExportCache
}

function startingLocalId(
  graph: SceneGraph,
  scan: GraphExportScan,
  assignedGuidValues: Iterable<string>,
  nextLocalId: number | undefined
): number {
  const last = maxClaimedLocalId(graph, scan.maxNodeLocalId, scan.propertyIds, assignedGuidValues)
  return Math.max(2, last + 1, nextLocalId ?? 0)
}

/**
 * The shared state of one write. The last await before the records: after it every record comes
 * from one synchronous pass over the document, and the font digests cover what that pass reads.
 */
export async function prepareFigExport(
  graph: SceneGraph,
  runtime: FigNodeChangeExportRuntime,
  options: FigExportSetupOptions = {}
): Promise<FigExportSetup> {
  const fontDigestMap = await settleFontDigestMap(graph, options.scopedRecordIds)
  const docGuid = { sessionID: 0, localID: 0 }

  const documentNc = makeDocumentNodeChange(docGuid, graph.documentColorSpace)
  const rootNode = graph.getNode(graph.rootId)
  if (rootNode) Object.assign(documentNc, rootNode.source.fig.rawNodeFields)
  applyDocumentPluginData(documentNc, graph, { withoutComments: options.withoutComments })

  const pages = graph.getPages(true)
  const nodeIdToGuid = new LazyNodeGuidMap()
  const assignedGuidValues = new LazyAssignedGuidSet()
  // No layer takes the document's GUID, which an imported "0:0" would, or an unread record's.
  assignedGuidValues.add(`${docGuid.sessionID}:${docGuid.localID}`)
  for (const {
    record: { guid }
  } of options.unreadVariables ?? [])
    if (guid) assignedGuidValues.add(guidToString(guid))
  const varIdToGuid = new Map<string, GUID>()
  const modeIdToGuid = new Map<string, GUID>()
  const propertyIdToGuid = new Map<string, GUID>()

  const scan = options.scan ?? scanGraphForExport(graph)
  const { sourceOwners, propertyIds, componentPropertyDefinitionsById, behaviourNodeIds } = scan
  const archiveRecordIds = archiveRecordIdSet(options.archiveRecordIds)
  // Before any canvas, variable or layer takes a counter GUID, so none collides with a reserved one.
  const localIdCounter = {
    value: startingLocalId(graph, scan, assignedGuidValues, options.nextLocalId)
  }

  const { canvasEntries, internalCanvasGuid } = buildCanvasEntries(
    graph,
    pages,
    docGuid,
    localIdCounter,
    nodeIdToGuid,
    assignedGuidValues,
    sourceOwners,
    !!options.unreadVariables?.length,
    options.scopedRecordIds
  )
  // Archive records keep their GUIDs: claim them lazily before any copy that kept one can.
  if (options.recordOwners && options.recordOwners.byGuid.size > 0) {
    const canvasNodeIds = new Set(nodeIdToGuid.keys())
    assignedGuidValues.bindRecordOwners(graph, options.recordOwners, canvasNodeIds)
    nodeIdToGuid.bindRecordOwners(graph, options.recordOwners.byNode)
  }

  // Assign variable GUIDs AFTER canvas entries so that source.id-derived
  // canvas GUIDs don't collide with generated variable GUIDs.
  const archived = options.archiveResourceIds
  assignVariableGuids(
    graph,
    localIdCounter,
    varIdToGuid,
    modeIdToGuid,
    assignedGuidValues,
    sourceOwners,
    archived
      ? (id) =>
          archived.has(id) ||
          (!archiveRecordIds.has(id) && ownGuid(id, sourceOwners, assignedGuidValues) !== null)
      : undefined
  )

  assignComponentPropertyGuids(
    propertyIds,
    localIdCounter,
    propertyIdToGuid,
    assignedGuidValues,
    sourceOwners,
    archived !== undefined
  )
  // Pages set modes as layers do, through the collection and mode GUIDs just assigned.
  for (const { page, canvasNc } of canvasEntries) {
    const node = graph.getNode(page.id)
    if (node) applyVariableModes({ graph, varIdToGuid, modeIdToGuid }, node, canvasNc)
  }
  const pluginDataOverrides = renamedBehaviourPluginData(
    graph,
    behaviourNodeIds,
    propertyIdToGuid,
    varIdToGuid
  )
  nodeIdToGuid.enableOwnGuids(graph, sourceOwners, assignedGuidValues)

  return {
    graph,
    runtime,
    docGuid,
    documentNc,
    localIdCounter,
    blobs: options.blobs ?? new FigBlobTable(),
    pages,
    canvasEntries,
    internalCanvasGuid,
    nodeIdToGuid,
    assignedGuidValues,
    varIdToGuid,
    modeIdToGuid,
    propertyIdToGuid,
    propertyCopyGuids: new Map<string, GUID>(),
    fontDigestMap,
    componentPropertyDefinitionsById,
    pluginDataOverrides,
    recordOwners: options.recordOwners?.byGuid,
    exportCache: options.exportCache ?? {},
    scan
  }
}

/** The serializer options a setup's records share. */
export function figExportRecordOptions(setup: FigExportSetup) {
  return {
    nodeIdToGuid: setup.nodeIdToGuid,
    fontDigestMap: setup.fontDigestMap,
    varIdToGuid: setup.varIdToGuid,
    assignedGuidValues: setup.assignedGuidValues,
    componentPropertyDefinitionsById: setup.componentPropertyDefinitionsById,
    modeIdToGuid: setup.modeIdToGuid,
    propertyIdToGuid: setup.propertyIdToGuid,
    propertyCopyGuids: setup.propertyCopyGuids,
    pluginDataOverrides: setup.pluginDataOverrides,
    recordOwners: setup.recordOwners,
    runtime: setup.runtime,
    exportCache: setup.exportCache
  }
}

export interface FigFileExtras {
  thumbnailPNG: Uint8Array
  metaJSON: string
  images: Array<{ name: string; data: Uint8Array }>
}

/** The `exported_at` a written `meta.json` records: 1980-01-01, as the archive's entries do. */
const FIG_EXPORTED_AT = new Date(Date.UTC(1980, 0, 1))

export interface FigFileExtrasOptions extends FigThumbnailOptions {
  /** The page the thumbnail shows; the cover page when absent. */
  pageId?: string
  /** The name `meta.json` records for the file. */
  documentName?: string
  /**
   * Leaves the document's comments out of the file, for a server that keeps them itself, as
   * Cloud does; the file is then never the opened archive as it was.
   */
  withoutComments?: boolean
}

/**
 * The thumbnail, metadata and images a written `.fig` carries besides its records, the images
 * under the names `nameImagesForFigma` gave them in those records. `images` is the copy of the
 * document's images those names were taken from: a still frame redrawn while the file is written
 * replaces its bytes under the same name, so reading the document's images here could store new
 * bytes under the SHA-1 of the old.
 */
export async function figFileExtras(
  graph: SceneGraph,
  images: ReadonlyMap<string, Uint8Array>,
  imageNames: ReadonlyMap<string, string>,
  options: FigFileExtrasOptions
): Promise<FigFileExtras> {
  // Internal pages hold library data, not anything a person drew, so the thumbnail skips them.
  const subject = documentThumbnailSubject(
    graph,
    options.pageId ?? figThumbnailPageId(graph.getPages())
  )
  const thumbnail = await renderFigThumbnail(graph, subject, options)
  const metaJSON = figArchiveMetaJSON({
    fileName: options.documentName || UNTITLED_FILE_NAME,
    backgroundColor: getPageColor(subject ? graph.getNode(subject.pageId) : undefined),
    thumbnailSize: thumbnail.size,
    renderCoordinates: thumbnail.region,
    // A fixed time rather than the time of the write, so the same document writes the same bytes.
    exportedAt: FIG_EXPORTED_AT
  })
  return {
    thumbnailPNG: thumbnail.png,
    metaJSON,
    images: figImageEntries(images, imageNames)
  }
}
