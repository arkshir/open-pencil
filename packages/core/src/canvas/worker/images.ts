import type { SceneGraph } from '@open-pencil/scene-graph'

import { canDecodeImagePreviews, createImagePreviewDecoder } from '#core/canvas/images/decoder'
import type { ImagePreviewDecoder } from '#core/canvas/images/previews'
import type { SkiaRenderer } from '#core/canvas/renderer/skia'

import type { WorkerGraphDelta } from './protocol'

/** Incremental image payload returned by {@link WorkerImageSyncTracker.diff}. */
export interface WorkerImageDiff {
  images: Array<[string, Uint8Array]>
  removedImages: string[]
  forgottenImages: string[]
  transfer: Transferable[]
}

/** Minimal renderer surface required when applying image deltas inside the worker. */
export interface WorkerImageRenderer {
  forgetImage(hash: string): void
  readonly images?: {
    readonly fillUsers: ReadonlyMap<string, ReadonlySet<string>>
  }
}

/** Per-document tracker deduplicating `graph.images` transfers by hash and byte reference. */
export interface WorkerImageSyncTracker {
  /** Records the current `graph.images` references after a full snapshot without copying bytes. */
  seed(graph: SceneGraph): void
  /** Marks `hash` for forced re-transfer (if present) and worker-side `forgetImage` eviction. */
  markForgotten(hash: string): void
  /** Returns whether `graph.images` or forgotten hashes differ from the last synced state. */
  hasChanges(graph: SceneGraph): boolean
  /** Computes isolated `.slice()` image transfers and deletions since the last snapshot or diff. */
  diff(graph: SceneGraph): WorkerImageDiff
  /** Clears tracked references when detaching or disposing a document mirror. */
  clear(): void
}

/** Copies every image entry into its own tight `ArrayBuffer` so transferring never detaches source bytes. */
export function copyImageEntries(entries: Iterable<readonly [string, Uint8Array]>): {
  images: Array<[string, Uint8Array]>
  transfer: Transferable[]
} {
  const images: Array<[string, Uint8Array]> = []
  const transfer: Transferable[] = []
  for (const [hash, bytes] of entries) {
    const copy = bytes.slice()
    transfer.push(copy.buffer)
    images.push([hash, copy])
  }
  return { images, transfer }
}

/**
 * Tracks `graph.images` by `Uint8Array` reference identity plus explicit `forgetImage` notices so:
 * - each hash is copied and transferred only once while unchanged,
 * - same-hash overwrites (e.g. shader/mesh frames) re-transfer and evict cached bitmaps, and
 * - main-thread `ArrayBuffer`s are never detached by `Transferable` posting.
 */
export function createWorkerImageSyncTracker(): WorkerImageSyncTracker {
  const synced = new Map<string, Uint8Array>()
  const forgotten = new Set<string>()

  function seed(graph: SceneGraph): void {
    synced.clear()
    forgotten.clear()
    for (const [hash, bytes] of graph.images) synced.set(hash, bytes)
  }

  function markForgotten(hash: string): void {
    forgotten.add(hash)
  }

  function hasChanges(graph: SceneGraph): boolean {
    if (forgotten.size > 0 || synced.size !== graph.images.size) return true
    for (const [hash, bytes] of graph.images) {
      if (synced.get(hash) !== bytes) return true
    }
    return false
  }

  function diff(graph: SceneGraph): WorkerImageDiff {
    const toCopy: Array<[string, Uint8Array]> = []
    const removedImages: string[] = []
    const forgottenOut = new Set<string>()

    for (const [hash, bytes] of graph.images) {
      const previous = synced.get(hash)
      const wasForgotten = forgotten.delete(hash)
      if (previous !== bytes || wasForgotten) {
        toCopy.push([hash, bytes])
        if (previous !== undefined || wasForgotten) forgottenOut.add(hash)
        synced.set(hash, bytes)
      }
    }

    for (const hash of synced.keys()) {
      if (!graph.images.has(hash)) {
        removedImages.push(hash)
        synced.delete(hash)
        forgotten.delete(hash)
      }
    }

    for (const hash of forgotten) forgottenOut.add(hash)
    forgotten.clear()

    const { images, transfer } = copyImageEntries(toCopy)
    return {
      images,
      removedImages,
      forgottenImages: [...forgottenOut],
      transfer
    }
  }

  function clear(): void {
    synced.clear()
    forgotten.clear()
  }

  return { seed, markForgotten, hasChanges, diff, clear }
}

/** Applies added, overwritten, forgotten, and removed image hashes to a worker `SceneGraph` mirror. */
export function applyWorkerImageDelta(
  graph: SceneGraph,
  renderers: Iterable<WorkerImageRenderer>,
  delta: Pick<WorkerGraphDelta, 'images' | 'removedImages' | 'forgottenImages' | 'nodes'>
): void {
  const evict = new Set<string>(delta.forgottenImages)
  const rendererList = [...renderers]
  const standaloneImages = delta.nodes.length === 0

  for (const [hash, bytes] of delta.images) {
    const existed = graph.images.has(hash)
    graph.images.set(hash, bytes)
    if (
      existed ||
      standaloneImages ||
      rendererList.some((renderer) => (renderer.images?.fillUsers.get(hash)?.size ?? 0) > 0)
    ) {
      evict.add(hash)
    }
  }

  for (const hash of delta.removedImages) {
    graph.images.delete(hash)
    evict.add(hash)
  }

  for (const hash of evict) {
    for (const renderer of rendererList) renderer.forgetImage(hash)
  }
}

/** Installs an in-worker downsampled image preview decoder when the runtime supports it. */
export function installWorkerImagePreviewDecoder(
  renderer: SkiaRenderer,
  onReady: () => void,
  factory?: () => ImagePreviewDecoder | null
): void {
  renderer.images.onPreviewReady = onReady
  let decoder: ImagePreviewDecoder | null = null
  if (factory) {
    decoder = factory()
  } else if (canDecodeImagePreviews()) {
    decoder = createImagePreviewDecoder()
  }
  if (decoder) renderer.images.previews.setDecoder(decoder)
}
