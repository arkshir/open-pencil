import type { CanvasKit, SkPicture } from '@open-pencil/canvaskit'
import type { SceneGraph } from '@open-pencil/scene-graph'

import type { SkiaRenderer } from '#core/canvas/renderer/skia'
import type { TransientCanvasPreview } from '#core/canvas/renderer/transient-previews'

import type { WorkerTransientPreviewCommand } from './protocol'

interface OwnedWorkerPreview {
  pageId: string
  picture: SkPicture
  replaceId?: string
  insertIndex?: number
}

/**
 * Owns worker-side deserialized `SkPicture` instances for one surface and guarantees
 * deterministic `.delete()` calls on replacement, deletion, clear, and surface teardown.
 */
export interface WorkerTransientPreviewStore {
  set(
    ck: CanvasKit,
    renderer: SkiaRenderer | null,
    graph: SceneGraph | null,
    command: Extract<WorkerTransientPreviewCommand, { type: 'set-transient-preview' }>
  ): boolean
  delete(renderer: SkiaRenderer | null, id: string): boolean
  clear(renderer: SkiaRenderer | null): boolean
  rebind(renderer: SkiaRenderer, graph: SceneGraph): void
}

function attachEntry(
  renderer: SkiaRenderer,
  graph: SceneGraph,
  id: string,
  entry: OwnedWorkerPreview
): void {
  renderer.transientPreviews.set(id, {
    graph,
    pageId: entry.pageId,
    picture: entry.picture,
    replaceId: entry.replaceId,
    insertIndex: entry.insertIndex
  })
}

/** Creates an isolated worker-side transient preview store for one canvas surface. */
export function createWorkerTransientPreviewStore(): WorkerTransientPreviewStore {
  const owned = new Map<string, OwnedWorkerPreview>()

  function removeOwned(renderer: SkiaRenderer | null, id: string): boolean {
    const existing = owned.get(id)
    if (!existing) return false
    owned.delete(id)
    renderer?.transientPreviews.delete(id)
    existing.picture.delete()
    return true
  }

  return {
    set(ck, renderer, graph, command) {
      const removed = removeOwned(renderer, command.id)
      const picture = ck.MakePicture(command.bytes)
      if (!picture) return removed
      const entry: OwnedWorkerPreview = {
        pageId: command.pageId,
        picture,
        replaceId: command.replaceId,
        insertIndex: command.insertIndex
      }
      owned.set(command.id, entry)
      if (renderer && graph) attachEntry(renderer, graph, command.id, entry)
      return true
    },
    delete(renderer, id) {
      return removeOwned(renderer, id)
    },
    clear(renderer) {
      if (owned.size === 0) {
        renderer?.transientPreviews.clear()
        return false
      }
      for (const entry of owned.values()) entry.picture.delete()
      owned.clear()
      renderer?.transientPreviews.clear()
      return true
    },
    rebind(renderer, graph) {
      renderer.transientPreviews.clear()
      for (const [id, entry] of owned) attachEntry(renderer, graph, id, entry)
    }
  }
}

/** Applies any transient preview protocol command to `store`, returning whether the scene changed. */
export function applyWorkerTransientPreviewCommand(
  ck: CanvasKit | null,
  store: WorkerTransientPreviewStore,
  renderer: SkiaRenderer | null,
  graph: SceneGraph | null,
  command: WorkerTransientPreviewCommand
): boolean {
  if (command.type === 'set-transient-preview') {
    return ck ? store.set(ck, renderer, graph, command) : false
  }
  if (command.type === 'delete-transient-preview') {
    return store.delete(renderer, command.id)
  }
  return store.clear(renderer)
}

/** Serializes a local `TransientCanvasPreview`'s `SkPicture` into raw bytes (null if deleted/empty). */
export function serializeTransientPreviewPicture(
  preview: TransientCanvasPreview
): Uint8Array | null {
  if (preview.picture.isDeleted()) return null
  return preview.picture.serialize()
}
