import { describe, expect, test } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'

import { applyWorkerImageDelta, createWorkerImageSyncTracker } from '#core/canvas/worker'

describe('worker image sync tracker', () => {
  test('transfers each hash once as an isolated slice without detaching main-thread buffers or subarrays', () => {
    const graph = new SceneGraph()
    const initial = new Uint8Array([1, 2, 3, 4])
    graph.images.set('initial', initial)

    const tracker = createWorkerImageSyncTracker()
    tracker.seed(graph)
    expect(tracker.hasChanges(graph)).toBe(false)
    expect(tracker.diff(graph)).toEqual({
      images: [],
      removedImages: [],
      forgottenImages: [],
      transfer: []
    })

    // Add a subarray view backed by a larger ArrayBuffer.
    const backing = new Uint8Array([99, 10, 20, 30, 88])
    const sub = backing.subarray(1, 4)
    graph.images.set('sub-img', sub)

    expect(tracker.hasChanges(graph)).toBe(true)
    const first = tracker.diff(graph)
    expect(first.images).toHaveLength(1)
    expect(first.images[0][0]).toBe('sub-img')
    expect(first.transfer).toHaveLength(1)
    expect(first.transfer[0]).not.toBe(backing.buffer)
    expect(first.forgottenImages).toEqual([])
    expect(first.removedImages).toEqual([])

    const cloned = structuredClone(first.images, { transfer: first.transfer })
    expect(Array.from(cloned[0][1])).toEqual([10, 20, 30])
    expect(cloned[0][1].byteOffset).toBe(0)
    expect(cloned[0][1].buffer.byteLength).toBe(3)
    // Main-thread backing buffer stays completely intact and un-detached.
    expect(Array.from(backing)).toEqual([99, 10, 20, 30, 88])
    expect(Array.from(sub)).toEqual([10, 20, 30])

    // Subsequent diff with unchanged references transfers nothing.
    expect(tracker.hasChanges(graph)).toBe(false)
    expect(tracker.diff(graph).images).toEqual([])
  })

  test('re-transfers same-hash overwrites, in-place forgotten mutations, and prunes deletions', () => {
    const graph = new SceneGraph()
    const frameV1 = new Uint8Array([1, 1, 1])
    graph.images.set('shader-frame', frameV1)

    const tracker = createWorkerImageSyncTracker()
    tracker.seed(graph)

    // Same-hash overwrite with a new Uint8Array (e.g. shader/mesh frame rasterization).
    const frameV2 = new Uint8Array([2, 2, 2])
    graph.images.set('shader-frame', frameV2)
    const overwrite = tracker.diff(graph)
    expect(overwrite.images.map(([hash]) => hash)).toEqual(['shader-frame'])
    expect(overwrite.forgottenImages).toEqual(['shader-frame'])
    const clonedV2 = structuredClone(overwrite.images, { transfer: overwrite.transfer })
    expect(Array.from(clonedV2[0][1])).toEqual([2, 2, 2])
    expect(Array.from(frameV2)).toEqual([2, 2, 2])

    // In-place mutation of the same Uint8Array instance signaled via forgetImage.
    frameV2[1] = 7
    tracker.markForgotten('shader-frame')
    expect(tracker.hasChanges(graph)).toBe(true)
    const inPlace = tracker.diff(graph)
    expect(inPlace.images.map(([hash]) => hash)).toEqual(['shader-frame'])
    expect(inPlace.forgottenImages).toEqual(['shader-frame'])
    expect(Array.from(inPlace.images[0][1])).toEqual([2, 7, 2])

    // Removing the hash emits removedImages and clears forgotten state cleanly.
    graph.images.delete('shader-frame')
    const removed = tracker.diff(graph)
    expect(removed.images).toEqual([])
    expect(removed.removedImages).toEqual(['shader-frame'])
    expect(tracker.hasChanges(graph)).toBe(false)
  })

  test('applies image deltas to the mirrored graph and calls forgetImage when cache eviction is required', () => {
    const mirror = new SceneGraph()
    const page = mirror.getPages()[0]
    const rect = mirror.createNode('RECTANGLE', page.id)
    const forgotten: string[] = []
    const fillUsers = new Map<string, Set<string>>([['late-used', new Set([rect.id])]])
    const renderer = {
      forgetImage(hash: string) {
        forgotten.push(hash)
      },
      images: { fillUsers }
    }

    // Brand-new image inserted alongside a node upsert does not trigger global forgetImage.
    applyWorkerImageDelta(mirror, [renderer], {
      nodes: [{ node: rect }],
      images: [['fresh', new Uint8Array([5, 6])]],
      removedImages: [],
      forgottenImages: []
    })
    expect(Array.from(mirror.images.get('fresh') ?? [])).toEqual([5, 6])
    expect(forgotten).toEqual([])

    // Overwriting an existing hash evicts decoded image caches.
    applyWorkerImageDelta(mirror, [renderer], {
      nodes: [{ node: rect }],
      images: [['fresh', new Uint8Array([7, 8])]],
      removedImages: [],
      forgottenImages: []
    })
    expect(Array.from(mirror.images.get('fresh') ?? [])).toEqual([7, 8])
    expect(forgotten).toEqual(['fresh'])

    // Late-arriving standalone image (e.g. collab room load) evicts caches so waiting nodes redraw.
    forgotten.length = 0
    applyWorkerImageDelta(mirror, [renderer], {
      nodes: [],
      images: [['late-standalone', new Uint8Array([9])]],
      removedImages: [],
      forgottenImages: []
    })
    expect(forgotten).toEqual(['late-standalone'])

    // Image previously recorded in fillUsers arriving alongside unrelated node edit also evicts.
    forgotten.length = 0
    applyWorkerImageDelta(mirror, [renderer], {
      nodes: [{ node: rect }],
      images: [['late-used', new Uint8Array([4])]],
      removedImages: [],
      forgottenImages: []
    })
    expect(forgotten).toEqual(['late-used'])

    // Deleting a hash prunes mirror.images and calls forgetImage.
    forgotten.length = 0
    applyWorkerImageDelta(mirror, [renderer], {
      nodes: [],
      images: [],
      removedImages: ['fresh'],
      forgottenImages: []
    })
    expect(mirror.images.has('fresh')).toBe(false)
    expect(forgotten).toEqual(['fresh'])
  })
})
