import type { FigArchiveRecordInfo } from '@open-pencil/fig'
import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import { documentThumbnail, documentThumbnailId } from '@open-pencil/scene-graph/thumbnail'

import type { ArchiveRecordOwners } from '#core/io/formats/fig/export/guid-index'
import type { FigFileExtrasOptions } from '#core/io/formats/fig/export/setup'
import { documentThumbnailSubject, figThumbnailPageId } from '#core/io/formats/fig/thumbnail-page'
import { populatePendingFigPage } from '#core/kiwi/fig/population/client'
import type { FigArchiveAccess } from '#core/kiwi/fig/session/archive/access'
import {
  archiveBaseline,
  type ArchiveBaseline,
  type ArchiveChangeSummary
} from '#core/kiwi/fig/session/archive/changes'
import { isReaderPagePending } from '#core/kiwi/fig/session/document-state'

import { enclosingComponent, enclosingComponents, findBeforeAncestor } from './components'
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
  pageId: string
  visitedComponents: Set<string>
  touchedComponents: Set<string>
}

/** Whether `nodeId` sits on `pageId` now or sat on `pageId` before edits. */
function isOrWasOnPage(
  graph: SceneGraph,
  baseline: ArchiveBaseline | undefined,
  nodeId: string,
  pageId: string
): boolean {
  if (nodeId === pageId || graph.pageOf(nodeId) === pageId) return true
  return findBeforeAncestor(graph, baseline, nodeId, (node) => node.id === pageId) !== undefined
}

/** Whether any direct or nested instance of `componentId` sits on `pageId`. */
function componentUsedOnPage(
  graph: SceneGraph,
  componentId: string,
  pageId: string,
  visited: Set<string>
): boolean {
  if (visited.has(componentId)) return false
  visited.add(componentId)
  for (const instanceId of graph.instanceIndex.get(componentId) ?? []) {
    if (graph.pageOf(instanceId) === pageId) return true
    const enclosing = enclosingComponent(graph, instanceId)
    if (enclosing && componentUsedOnPage(graph, enclosing.id, pageId, visited)) return true
  }
  return false
}

/** Whether a touched node can alter the visual appearance or selection of `state.pageId`. */
function touchedAffectsThumbnailPage(state: ThumbnailScanState, id: string): boolean {
  const { graph, baseline, pageId, visitedComponents, touchedComponents } = state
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
  if (node?.sharedStyleType || before?.sharedStyleType) return true
  if (isOrWasOnPage(graph, baseline, id, pageId)) return true
  for (const component of enclosingComponents(graph, baseline, id)) {
    touchedComponents.add(component.id)
    if (componentUsedOnPage(graph, component.id, pageId, visitedComponents)) return true
  }
  return false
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
  { graph, archive, owners }: Pick<ArchiveThumbnailContext, 'graph' | 'archive' | 'owners'>,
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

/** Resolves the page ID whose contents determine the archive thumbnail, including unloaded explicit thumbnails. */
async function resolveThumbnailPageId(
  context: ArchiveThumbnailContext,
  baseline: ArchiveBaseline | undefined,
  explicitThumbnail: SceneNode | null
): Promise<string | null> {
  const unloadedPageId = explicitThumbnail
    ? null
    : await unloadedExplicitThumbnailPageId(context, baseline)
  if (unloadedPageId) return unloadedPageId
  const defaultPageId = figThumbnailPageId(context.graph.getPages())
  if (!explicitThumbnail && context.options.pageId && context.options.pageId !== defaultPageId) {
    return null
  }
  return (
    documentThumbnailSubject(context.graph, context.options.pageId ?? defaultPageId)?.pageId ?? null
  )
}

/** Whether any edited component is used on an unloaded thumbnail page. */
async function pendingThumbnailUsesComponents(
  { graph, archive, owners }: Pick<ArchiveThumbnailContext, 'graph' | 'archive' | 'owners'>,
  pageId: string,
  touchedComponents: ReadonlySet<string>
): Promise<boolean> {
  if (touchedComponents.size === 0 || !isReaderPagePending(graph, pageId)) return false
  const pageGuid = owners.byNode.get(pageId)
  const componentGuids = [...touchedComponents].flatMap((id) => owners.byNode.get(id) ?? [])
  if (!pageGuid || componentGuids.length === 0) return false
  return (await archive.componentPages(componentGuids)).includes(pageGuid)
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
  const pageId = await resolveThumbnailPageId(input, baseline, explicitThumbnail)
  if (!pageId) return false

  const scanState: ThumbnailScanState = {
    graph,
    baseline,
    pageId,
    visitedComponents: new Set(),
    touchedComponents: new Set()
  }
  for (const id of changes.touched) {
    if (touchedAffectsThumbnailPage(scanState, id)) return false
  }
  for (const id of plannedRecords) {
    if (isOrWasOnPage(graph, baseline, id, pageId)) return false
  }
  // If the thumbnail page has not loaded yet, `graph.instanceIndex` does not cover its instances,
  // so ask the archive whether any edited component is used on that page.
  return !(await pendingThumbnailUsesComponents(input, pageId, scanState.touchedComponents))
}

/**
 * Ensures the page a thumbnail redraw will render is loaded before calling `figFileExtras`, so
 * redrawing after e.g. a neutral component edit, deleted explicit thumbnail, or variable change
 * renders the real page instead of a 1×1 placeholder.
 */
export async function ensureThumbnailPageLoaded(context: ArchiveThumbnailContext): Promise<void> {
  const { graph, options } = context
  const unloadedPageId = await unloadedExplicitThumbnailPageId(context, archiveBaseline(graph))
  if (unloadedPageId) await populatePendingFigPage(graph, unloadedPageId)
  // Re-resolve after hydrating any unloaded explicit thumbnail so that if it was deleted or is no
  // longer eligible, a pending fallback page (such as Cover) is hydrated before rendering.
  const subject = documentThumbnailSubject(graph, options.pageId ?? figThumbnailPageId(graph.getPages()))
  if (subject) await populatePendingFigPage(graph, subject.pageId)
}
