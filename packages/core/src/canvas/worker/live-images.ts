import type { CanvasKit, Image } from '@open-pencil/canvaskit'
import type { SceneGraph } from '@open-pencil/scene-graph'

import type { SkiaRenderer } from '#core/canvas/renderer/skia'

import type { WorkerLiveImageFrame, WorkerSetLiveImageCommand } from './protocol'

type RGBAFrame = Extract<WorkerLiveImageFrame, { kind: 'rgba' }>

/** Outcome of applying one `set-live-image` command inside the canvas worker. */
export interface WorkerLiveImageApplyResult {
  changed: boolean
  bitmapUnsupported: boolean
}

/**
 * Manages live shader frames installed on a worker `SkiaRenderer`'s `images.live` map.
 * Separates CPU-backed RGBA fallback `SkImage`s from GPU textures so `updateTextureFromSource`
 * is never invoked on a raster image, tracks owning node IDs for full invalidation on clear,
 * and deterministically closes every transferred `ImageBitmap`.
 */
export interface WorkerLiveImageStore {
  apply(
    renderer: SkiaRenderer | null,
    graph: SceneGraph | null,
    command: WorkerSetLiveImageCommand
  ): WorkerLiveImageApplyResult
  reset(): void
}

/** Serializes a `set-live-image` command and its transferable list, copying RGBA pixels safely. */
export function buildSetLiveImageTransfer(
  surfaceId: string,
  hash: string,
  nodeIds: readonly string[],
  frame: WorkerLiveImageFrame | null
): { command: WorkerSetLiveImageCommand; transfer: Transferable[] } {
  const ids = [...nodeIds]
  if (!frame) {
    return {
      command: { type: 'set-live-image', surfaceId, hash, nodeIds: ids, frame: null },
      transfer: []
    }
  }
  if (frame.kind === 'bitmap') {
    return {
      command: { type: 'set-live-image', surfaceId, hash, nodeIds: ids, frame },
      transfer: [frame.bitmap]
    }
  }
  const pixels = frame.pixels.slice()
  return {
    command: {
      type: 'set-live-image',
      surfaceId,
      hash,
      nodeIds: ids,
      frame: {
        kind: 'rgba',
        width: frame.width,
        height: frame.height,
        pixels,
        ...(frame.alphaType !== undefined && { alphaType: frame.alphaType })
      }
    },
    transfer: [pixels.buffer]
  }
}

/** Safely closes a transferred `ImageBitmap` frame if present. */
export function closeWorkerLiveImageFrame(frame: WorkerLiveImageFrame | null): void {
  if (frame?.kind !== 'bitmap') return
  try {
    frame.bitmap.close()
    // oxlint-disable-next-line @open-pencil/runtime/no-silent-catch -- Closing an already-closed or neutered bitmap during teardown is safe to ignore.
  } catch {}
}

function makeRGBAImage(ck: CanvasKit, frame: RGBAFrame): Image | null {
  return ck.MakeImage(
    {
      width: frame.width,
      height: frame.height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: frame.alphaType === 'premul' ? ck.AlphaType.Premul : ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB
    },
    frame.pixels,
    frame.width * 4
  )
}

function decodeBitmapToRGBA(bitmap: ImageBitmap): RGBAFrame | null {
  if (typeof OffscreenCanvas === 'undefined' || bitmap.width <= 0 || bitmap.height <= 0) return null
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(bitmap, 0, 0)
    const { data, width, height } = context.getImageData(0, 0, bitmap.width, bitmap.height)
    return {
      kind: 'rgba',
      width,
      height,
      pixels: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      alphaType: 'unpremul'
    }
  } catch {
    return null
  }
}

function tryUploadBitmapTexture(
  renderer: SkiaRenderer,
  hash: string,
  bitmap: ImageBitmap
): boolean {
  try {
    return renderer.setLiveImage(hash, bitmap)
  } catch {
    renderer.setLiveImage(hash, null)
    return false
  }
}

function invalidateTargets(
  renderer: SkiaRenderer,
  graph: SceneGraph | null,
  nodeIds: Iterable<string>
): void {
  for (const id of nodeIds) renderer.redrawNode(id, graph ?? undefined)
  renderer.invalidateScenePicture()
}

/** Creates an isolated worker-side live image manager for one canvas surface. */
export function createWorkerLiveImageStore(): WorkerLiveImageStore {
  const rasterHashes = new Set<string>()
  const nodeIdsByHash = new Map<string, Set<string>>()

  function collectTargets(hash: string, incoming: readonly string[]): Set<string> {
    const previous = nodeIdsByHash.get(hash)
    return previous ? new Set([...previous, ...incoming]) : new Set(incoming)
  }

  function installRGBA(
    renderer: SkiaRenderer,
    graph: SceneGraph | null,
    hash: string,
    frame: RGBAFrame,
    incomingNodeIds: readonly string[],
    targets: Set<string>
  ): boolean {
    const had = renderer.images.live.has(hash)
    renderer.setLiveImage(hash, null)
    const image = makeRGBAImage(renderer.ck, frame)
    if (image) {
      renderer.images.live.set(hash, { image, surface: renderer.surface })
      rasterHashes.add(hash)
      nodeIdsByHash.set(hash, new Set(incomingNodeIds))
      invalidateTargets(renderer, graph, targets)
      return true
    }
    rasterHashes.delete(hash)
    nodeIdsByHash.delete(hash)
    if (had) invalidateTargets(renderer, graph, targets)
    return had
  }

  return {
    apply(renderer, graph, command) {
      try {
        if (!renderer) return { changed: false, bitmapUnsupported: false }
        const { hash, nodeIds, frame } = command
        const targets = collectTargets(hash, nodeIds)

        if (!frame) {
          const had = renderer.images.live.has(hash)
          rasterHashes.delete(hash)
          nodeIdsByHash.delete(hash)
          renderer.setLiveImage(hash, null)
          if (had) invalidateTargets(renderer, graph, targets)
          return { changed: had, bitmapUnsupported: false }
        }

        if (frame.kind === 'rgba') {
          const changed = installRGBA(renderer, graph, hash, frame, nodeIds, targets)
          return { changed, bitmapUnsupported: false }
        }

        const had = renderer.images.live.has(hash)
        if (rasterHashes.has(hash)) {
          renderer.setLiveImage(hash, null)
          rasterHashes.delete(hash)
        }
        if (tryUploadBitmapTexture(renderer, hash, frame.bitmap)) {
          nodeIdsByHash.set(hash, new Set(nodeIds))
          invalidateTargets(renderer, graph, targets)
          return { changed: true, bitmapUnsupported: false }
        }
        const decoded = decodeBitmapToRGBA(frame.bitmap)
        if (decoded && installRGBA(renderer, graph, hash, decoded, nodeIds, targets)) {
          return { changed: true, bitmapUnsupported: false }
        }
        nodeIdsByHash.delete(hash)
        if (had) invalidateTargets(renderer, graph, targets)
        return { changed: had, bitmapUnsupported: true }
      } finally {
        closeWorkerLiveImageFrame(command.frame)
      }
    },
    reset() {
      rasterHashes.clear()
      nodeIdsByHash.clear()
    }
  }
}
