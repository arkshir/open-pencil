import type { FigArchiveRecordInfo } from '@open-pencil/fig'
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import { documentThumbnail, documentThumbnailId } from '@open-pencil/scene-graph/thumbnail'

import type { ArchiveRecordOwners } from '#core/io/formats/fig/export/guid-index'
import type { FigFileExtrasOptions } from '#core/io/formats/fig/export/setup'
import { canRenderFigThumbnail } from '#core/io/formats/fig/export/thumbnail'
import { documentThumbnailSubject, figThumbnailPageId } from '#core/io/formats/fig/thumbnail-page'
import { populatePendingFigPage } from '#core/kiwi/fig/population/client'
import type { FigArchiveAccess } from '#core/kiwi/fig/session/archive/access'
import {
  archiveBaseline,
  type ArchiveBaseline,
  type ArchiveChangeSummary
} from '#core/kiwi/fig/session/archive/changes'
import { isReaderPagePending } from '#core/kiwi/fig/session/document-state'

import { affectedComponents, enclosingComponent, findBeforeAncestor } from './components'
import { hasSharedStyleDelta } from './fields'

/** Shared context for thumbnail reuse and hydration during a patched `.fig` save. */
export interface ArchiveThumbnailContext {
  graph: SceneGraph
  archive: FigArchiveAccess
  owners: ArchiveRecordOwners
  options: FigFileExtrasOptions
}

export interface CanKeepArchiveThumbnailInput extends ArchiveThumbnailContext {
  info: FigArchiveRecordInfo
  changes: ArchiveChangeSummary
  plannedRecords: ReadonlySet<string>
}

interface ThumbnailScanState {
  graph: SceneGraph
  baseline: ArchiveBaseline | undefined
  pageIds: ReadonlySet<string>
  visitedComponents: Set<string>
  touchedComponents: Set<string>
}

/** Whether `nodeId` sits on any page in `pageIds` now or sat on one before edits. */
function isOrWasOnAnyPage(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  nodeId: string,
  pageIds: ReadonlySet<string>
): boolean {
  const currentPage = graph.pageOf(nodeId)
  if (pageIds.has(nodeId) || (currentPage !== null && pageIds.has(currentPage))) return true
  return findBeforeAncestor(graph, baseline, nodeId, (node) => pageIds.has(node.id)) !== undefined
}

/** Whether any direct or nested instance of `componentId` sits on any page in `pageIds`. */
function componentUsedOnAnyPage(
  graph: SceneGraph,
  componentId: string,
  pageIds: ReadonlySet<string>,
  visited: Set<string>
): boolean {
  if (visited.has(componentId)) return false
  visited.add(componentId)
  for (const instanceId of graph.instanceIndex.get(componentId) ?? []) {
    const pageId = graph.pageOf(instanceId)
    if (pageId !== null && pageIds.has(pageId)) return true
    const enclosing = enclosingComponent(graph, instanceId)
    if (enclosing && componentUsedOnAnyPage(graph, enclosing.id, pageIds, visited)) return true
  }
  return false
}

/** Records components affected by `id` and reports whether any is used on `state.pageIds`. */
function markComponentsForThumbnail(state: ThumbnailScanState, id: string): boolean {
  const { graph, baseline, pageIds, visitedComponents, touchedComponents } = state
  for (const component of affectedComponents(graph, baseline, id)) {
    touchedComponents.add(component.id)
    if (componentUsedOnAnyPage(graph, component.id, pageIds, visitedComponents)) return true
  }
  return false
}

/** Whether a touched node can alter the visual appearance or selection of `state.pageIds`. */
function touchedAffectsThumbnailPage(state: ThumbnailScanState, id: string): boolean {
  const { graph, baseline, pageIds } = state
  const node = graph.getNode(id)
  const before = baseline?.before.get(id)
  // Deleting a top-level layer on another page touches that page's CANVAS; only adding, removing,
  // or renaming a page can change which page counts as the Cover page.
  if (
    (node?.type === 'CANVAS' || before?.type === 'CANVAS') &&
    (!node || !before || node.name !== before.name)
  ) {
    return true
  }
  if (!baseline && node?.sharedStyleType) return true
  if (isOrWasOnAnyPage(graph, baseline, id, pageIds)) return true
  return markComponentsForThumbnail(state, id)
}

/** Whether an explicit `Set as thumbnail` layer was deleted, reparented, or directly edited. */
function explicitThumbnailInvalidated(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  changes: ArchiveChangeSummary,
  explicitThumbnail: SceneNode | null
): boolean {
  const thumbnailId = documentThumbnailId(graph)
  if (!thumbnailId) return false
  return (
    changes.touched.has(thumbnailId) ||
    (!explicitThumbnail && Boolean(baseline?.before.has(thumbnailId)))
  )
}

/** Page ID holding an explicit `Set as thumbnail` layer on a page not loaded yet, if any. */
async function unloadedExplicitThumbnailPageId(
  { graph, archive, owners }: ArchiveThumbnailContext,
  baseline: ArchiveBaseline | undefined
): Promise<string | null> {
  const thumbnailId = documentThumbnailId(graph)
  if (!thumbnailId || graph.nodes.has(thumbnailId) || baseline?.before.has(thumbnailId)) {
    return null
  }
  const thumbnailGuid = owners.byNode.get(thumbnailId) ?? thumbnailId
  const [pageGuid] = await archive.recordPages([thumbnailGuid])
  return pageGuid ? (owners.byGuid.get(pageGuid) ?? null) : null
}

/**
 * Resolves every page ID whose contents may determine the archive thumbnail. When an explicit
 * `Set as thumbnail` layer lives on an unloaded page, its eligibility is unverified (it may have
 * been nested inside another frame before saving, leaving the fallback page as the thumbnail),
 * so both its page and the fallback page are guarded.
 */
async function resolveThumbnailPageIds(
  context: ArchiveThumbnailContext,
  baseline: ArchiveBaseline | undefined,
  explicitThumbnail: SceneNode | null
): Promise<ReadonlySet<string> | null> {
  const defaultPageId = figThumbnailPageId(context.graph.getPages())
  if (!explicitThumbnail && context.options.pageId && context.options.pageId !== defaultPageId) {
    return null
  }
  const unloadedPageId = explicitThumbnail
    ? null
    : await unloadedExplicitThumbnailPageId(context, baseline)
  const fallbackPageId =
    documentThumbnailSubject(context.graph, context.options.pageId ?? defaultPageId)?.pageId ?? null
  const pageIds = new Set<string>()
  if (unloadedPageId) pageIds.add(unloadedPageId)
  if (fallbackPageId) pageIds.add(fallbackPageId)
  return pageIds.size > 0 ? pageIds : null
}

/** Whether any edited component is used on any unloaded page in `pageIds`. */
async function pendingThumbnailUsesComponents(
  { graph, archive, owners }: ArchiveThumbnailContext,
  pageIds: ReadonlySet<string>,
  touchedComponents: ReadonlySet<string>
): Promise<boolean> {
  if (touchedComponents.size === 0) return false
  const pendingGuids = [...pageIds].flatMap((id) => {
    if (!isReaderPagePending(graph, id)) return []
    const guid = owners.byNode.get(id)
    return guid ? [guid] : []
  })
  if (pendingGuids.length === 0) return false
  const componentGuids = [...touchedComponents].flatMap((id) => owners.byNode.get(id) ?? [])
  if (componentGuids.length === 0) return false
  const usedPages = new Set(await archive.componentPages(componentGuids))
  return pendingGuids.some((guid) => usedPages.has(guid))
}

/**
 * Whether the archive's existing `thumbnail.png` and `meta.json` framing remain valid after this
 * patch, letting the save skip synchronous Skia thumbnail rendering.
 */
export async function canKeepArchiveThumbnail(
  input: CanKeepArchiveThumbnailInput
): Promise<boolean> {
  const { graph, info, changes, plannedRecords } = input
  if (!info.hasThumbnail) return false
  if (changes.changedVariables.size > 0 || changes.collectionsChanged || changes.documentChanged) {
    return false
  }
  // Changing Set as thumbnail or page order touches `rootId`.
  if (changes.touched.has(graph.rootId)) return false
  const baseline = archiveBaseline(graph)
  if (baseline && hasSharedStyleDelta(graph, baseline)) return false
  const explicitThumbnail = documentThumbnail(graph)
  if (explicitThumbnailInvalidated(graph, baseline, changes, explicitThumbnail)) return false
  const pageIds = await resolveThumbnailPageIds(input, baseline, explicitThumbnail)
  if (!pageIds) return false

  const scanState: ThumbnailScanState = {
    graph,
    baseline,
    pageIds,
    visitedComponents: new Set(),
    touchedComponents: new Set()
  }
  for (const id of changes.touched) {
    if (touchedAffectsThumbnailPage(scanState, id)) return false
  }
  for (const id of plannedRecords) {
    if (isOrWasOnAnyPage(graph, baseline, id, pageIds)) return false
    if (markComponentsForThumbnail(scanState, id)) return false
  }
  // If any candidate thumbnail page has not loaded yet, `graph.instanceIndex` does not cover its
  // instances, so ask the archive whether any edited component is used on those pages.
  return !(await pendingThumbnailUsesComponents(input, pageIds, scanState.touchedComponents))
}

/**
 * Ensures the page a thumbnail redraw will render is loaded before calling `figFileExtras`, so
 * redrawing after e.g. a neutral component edit, deleted explicit thumbnail, or variable change
 * renders the real page instead of a 1×1 placeholder.
 */
export async function ensureThumbnailPageLoaded(context: ArchiveThumbnailContext): Promise<void> {
  const { graph, options } = context
  if (!canRenderFigThumbnail(options)) return
  const unloadedPageId = await unloadedExplicitThumbnailPageId(context, archiveBaseline(graph))
  if (unloadedPageId) await populatePendingFigPage(graph, unloadedPageId)
  // Re-resolve after hydrating any unloaded explicit thumbnail so that if it was deleted or is no
  // longer eligible, a pending fallback page (such as Cover) is hydrated before rendering.
  const subject = documentThumbnailSubject(
    graph,
    options.pageId ?? figThumbnailPageId(graph.getPages())
  )
  if (subject) await populatePendingFigPage(graph, subject.pageId)
}
