import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'

import type { SkiaRenderer } from '#core/canvas/renderer/skia'
import { DEFAULT_FONT_FAMILY } from '#core/constants'
import { shownText } from '#core/text/case'
import {
  EMOJI_METRICS_FAMILY,
  mayHoldEmoji,
  NOTO_COLOR_EMOJI_FAMILY,
  savedEmojiCharacters
} from '#core/text/emoji'
import { fallbackDrawsCharacter } from '#core/text/fallbacks'
import { isHarfBuzzLoaded, loadHarfBuzz } from '#core/text/font/harfbuzz'
import type { FontManager } from '#core/text/font/manager'
import type { FontReplicationResult, FontReplicationUpdate } from '#core/text/font/replication'
import { collectNodeFontFaceRefs } from '#core/text/requirements/collect'

import type { WorkerCommand, WorkerGraphSnapshot, WorkerPlaceholders } from './protocol'

/** Minimal mirrored-document slice needed by worker font and blocked-node handlers. */
export interface WorkerFontDocumentLike {
  graph: SceneGraph
  revision: number
}

/** Minimal worker-surface slice needed by worker font and blocked-node handlers. */
export interface WorkerFontSurfaceLike {
  readonly documentId: string
  readonly renderer: SkiaRenderer | null
  dirty: boolean
}

function textNeedsScriptFallback(node: SceneNode, arabic: boolean, cjk: boolean): boolean {
  if (!arabic && !cjk) return false
  for (const character of shownText(node)) {
    if (
      (arabic && fallbackDrawsCharacter('arabic', character)) ||
      (cjk && fallbackDrawsCharacter('cjk', character))
    ) {
      return true
    }
  }
  return false
}

function textUsesEmoji(node: SceneNode): boolean {
  return mayHoldEmoji(shownText(node)) || savedEmojiCharacters(node).length > 0
}

/**
 * Returns the IDs of `TEXT` nodes in `graph` whose glyphs or fallback chain can change after
 * `result` applies to `fonts`, leaving unrelated shapes and other-family text tiles cached.
 */
export function findAffectedTextNodeIds(
  graph: SceneGraph,
  fonts: FontManager,
  result: FontReplicationResult
): string[] {
  if (!result.changed) return []
  const changedFamilies = new Set(result.families)
  const affectsEmoji =
    changedFamilies.has(NOTO_COLOR_EMOJI_FAMILY) || changedFamilies.has(EMOJI_METRICS_FAMILY)
  const affectsDefault = changedFamilies.has(DEFAULT_FONT_FAMILY)
  const affectsArabic =
    result.arabicFallbacksChanged ||
    fonts.getArabicFallbackFamilies().some((family) => changedFamilies.has(family))
  const affectsCJK =
    result.cjkFallbacksChanged ||
    fonts.getCJKFallbackFamilies().some((family) => changedFamilies.has(family))

  const affected: string[] = []
  for (const node of graph.getAllNodes()) {
    if (node.type !== 'TEXT') continue
    const refs = collectNodeFontFaceRefs(node)
    if (refs.some((ref) => changedFamilies.has(ref.family))) {
      affected.push(node.id)
      continue
    }
    if (
      affectsDefault &&
      (node.text.length > 0 || refs.some((ref) => !fonts.isLoaded(ref.family)))
    ) {
      affected.push(node.id)
      continue
    }
    if (affectsEmoji && textUsesEmoji(node)) {
      affected.push(node.id)
      continue
    }
    if (textNeedsScriptFallback(node, affectsArabic, affectsCJK)) {
      affected.push(node.id)
    }
  }
  return affected
}

function invalidateSurfacesForFontResult<Surface extends WorkerFontSurfaceLike>(
  fonts: FontManager,
  result: FontReplicationResult,
  documents: ReadonlyMap<string, WorkerFontDocumentLike>,
  surfaces: Iterable<Surface>,
  scheduleRedraw: (surface: Surface) => void
): void {
  const affectedByDoc = new Map<string, string[]>()
  for (const surface of surfaces) {
    const renderer = surface.renderer
    if (!renderer) continue
    renderer.syncFontGeneration()
    const doc = documents.get(surface.documentId)
    if (!doc) continue
    let affectedIds = affectedByDoc.get(surface.documentId)
    if (!affectedIds) {
      affectedIds = findAffectedTextNodeIds(doc.graph, fonts, result)
      affectedByDoc.set(surface.documentId, affectedIds)
    }
    if (affectedIds.length === 0) continue
    for (const id of affectedIds) {
      const node = doc.graph.getNode(id)
      if (node) node.textPicture = null
      renderer.textFonts.pictureGenerations.delete(id)
    }
    renderer.invalidateNodesForFonts(doc.graph, affectedIds)
    surface.dirty = true
    scheduleRedraw(surface)
  }
}

/**
 * Registers a replicated font batch in the worker's `FontManager`, syncs each renderer's font
 * generation, invalidates only affected text layers, and ensures HarfBuzz is loaded for outline
 * and glyph-coverage lookups.
 */
export function applyWorkerFontUpdate<Surface extends WorkerFontSurfaceLike>(
  fonts: FontManager,
  update: FontReplicationUpdate,
  documents: ReadonlyMap<string, WorkerFontDocumentLike>,
  surfaces: Iterable<Surface>,
  scheduleRedraw: (surface: Surface) => void,
  isDisposed: () => boolean
): FontReplicationResult {
  const result = fonts.applyReplication(update)
  if (!result.changed) return result
  invalidateSurfacesForFontResult(fonts, result, documents, surfaces, scheduleRedraw)
  if (!isHarfBuzzLoaded() && update.files.length > 0) {
    void loadHarfBuzz().then((loaded) => {
      if (!loaded || isDisposed()) return undefined
      invalidateSurfacesForFontResult(fonts, result, documents, surfaces, scheduleRedraw)
      return undefined
    })
  }
  return result
}

/** Replaces the mirrored blocked-node set on a newly attached or replaced worker `SceneGraph`. */
export function setWorkerDocumentBlockedNodes(
  fonts: FontManager,
  graph: SceneGraph,
  blockedNodeIds: readonly string[] | undefined
): void {
  if (!blockedNodeIds || blockedNodeIds.length === 0) return
  fonts.applyBlockedNodes(graph, { replace: blockedNodeIds })
}

/** Applies a host-sent blocked-node delta to a mirrored document and redraws toggled nodes. */
export function applyWorkerBlockedNodes<Surface extends WorkerFontSurfaceLike>(
  fonts: FontManager,
  doc: WorkerFontDocumentLike,
  documentId: string,
  documentRevision: number,
  block: readonly string[],
  unblock: readonly string[],
  surfaces: Iterable<Surface>,
  scheduleRedraw: (surface: Surface) => void
): void {
  if (documentRevision > doc.revision) doc.revision = documentRevision
  const toggled = fonts.applyBlockedNodes(doc.graph, { block, unblock })
  for (const surface of surfaces) {
    if (surface.documentId !== documentId || !surface.renderer) continue
    for (const id of toggled) surface.renderer.redrawNode(id, doc.graph)
    if (toggled.length > 0) surface.renderer.invalidateNodesForFonts(doc.graph, toggled)
    surface.dirty = true
    scheduleRedraw(surface)
  }
}

/** Configures bundled font URLs and disables direct online font fetches inside a worker runtime. */
export function configureWorkerFonts(
  fonts: FontManager,
  bundledFontURLs: Readonly<Record<string, string>>
): void {
  fonts.setBundledFontLocator((file) => bundledFontURLs[file] ?? `/${file}`)
  fonts.setOnlineFontProviders({
    google: false,
    fontsource: false,
    bunny: false,
    fontshare: false
  })
}

/** Binds font replication and blocked-node handling to a worker runtime's document/surface maps. */
export function createWorkerFontSync<Surface extends WorkerFontSurfaceLike>(params: {
  fonts: FontManager
  documents: ReadonlyMap<string, WorkerFontDocumentLike>
  surfaces: ReadonlyMap<string, Surface>
  scheduleRedraw: (surface: Surface) => void
  isDisposed: () => boolean
}) {
  return {
    handleCommand(command: WorkerCommand): boolean {
      if (command.type === 'sync-fonts') {
        applyWorkerFontUpdate(
          params.fonts,
          command.update,
          params.documents,
          params.surfaces.values(),
          params.scheduleRedraw,
          params.isDisposed
        )
        return true
      }
      if (command.type === 'update-blocked-nodes') {
        const doc = params.documents.get(command.documentId)
        if (doc) {
          applyWorkerBlockedNodes(
            params.fonts,
            doc,
            command.documentId,
            command.documentRevision,
            command.block,
            command.unblock,
            params.surfaces.values(),
            params.scheduleRedraw
          )
        }
        return true
      }
      return false
    },
    setDocumentBlocked(graph: SceneGraph, blockedNodeIds: readonly string[] | undefined): void {
      setWorkerDocumentBlockedNodes(params.fonts, graph, blockedNodeIds)
    }
  }
}

/** Whether two {@link WorkerPlaceholders} payloads carry identical strings. */
export function placeholdersEqual(left: WorkerPlaceholders, right: WorkerPlaceholders): boolean {
  return (
    left.stickyPlaceholder === right.stickyPlaceholder &&
    left.connectorLabelPlaceholder === right.connectorLabelPlaceholder
  )
}

/** Builds a `set-document` command attaching any currently blocked node IDs for `graph`. */
export function buildSetDocumentCommand(
  fonts: FontManager,
  documentId: string,
  graph: SceneGraph,
  documentRevision: number,
  snapshot: WorkerGraphSnapshot
): Extract<WorkerCommand, { type: 'set-document' }> {
  const command: Extract<WorkerCommand, { type: 'set-document' }> = {
    type: 'set-document',
    documentId,
    documentRevision,
    snapshot
  }
  const blockedNodeIds = fonts.blockedNodeIds(graph)
  if (blockedNodeIds.length > 0) command.blockedNodeIds = blockedNodeIds
  return command
}

/** Subscribes `fonts` replication onto a host command poster, transferring each cloned font buffer. */
export function subscribeHostFontReplication(
  fonts: FontManager,
  post: (command: WorkerCommand, transfer?: Transferable[]) => void
): () => void {
  return fonts.subscribeReplication((update) => {
    const transfer: Transferable[] = update.files.map((file) => file.data)
    post({ type: 'sync-fonts', update }, transfer)
  })
}
