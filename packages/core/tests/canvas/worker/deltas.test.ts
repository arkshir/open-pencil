import { describe, expect, test } from 'bun:test'

import { SceneGraph, type SceneNode } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { expectDefined } from '@open-pencil/test-support/assert'

import {
  applyWorkerGraphDelta,
  captureWorkerGraphSnapshot,
  restoreWorkerGraphSnapshot,
  trackWorkerGraphDeltas,
  type WorkerDeltaBatch,
  type WorkerDeltaRenderer
} from '#core/canvas/worker'
import { applyDocumentDeltaToSurfaces } from '#core/canvas/worker/deltas'

function createSpyRenderer() {
  const calls: string[] = []
  const renderer: WorkerDeltaRenderer = {
    invalidateVectorPath(id: string) {
      calls.push(`vector:${id}`)
    },
    invalidateNodePicture(id: string, keys?: readonly (keyof SceneNode)[]) {
      calls.push(keys ? `picture:${id}:${[...keys].sort().join(',')}` : `picture:${id}`)
    },
    forgetNode(id: string) {
      calls.push(`forgetNode:${id}`)
    },
    redrawPatternTargetsAround(id: string) {
      calls.push(`pattern:${id}`)
    },
    redrawNode(id: string) {
      calls.push(`redraw:${id}`)
    },
    forgetImage(hash: string) {
      calls.push(`forgetImage:${hash}`)
    },
    tiledScene: {
      invalidateNode(id: string) {
        calls.push(`tileNode:${id}`)
      },
      invalidateStructure(id?: string, parentId?: string | null) {
        calls.push(`tileStruct:${id ?? '*'}:${parentId ?? 'null'}`)
      }
    }
  }
  return { renderer, calls }
}

function cloneBatch(batch: WorkerDeltaBatch): WorkerDeltaBatch {
  const delta = structuredClone(
    batch.delta,
    batch.transfer.length ? { transfer: batch.transfer } : undefined
  )
  return { delta, transfer: [] }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('worker graph delta tracker and applicator', () => {
  test('streams create, update, reparent, reorder, delete, and moved-out child survival with exact invalidation', async () => {
    const source = new SceneGraph()
    const page = source.getPages()[0]
    const mirror = restoreWorkerGraphSnapshot(
      structuredClone(captureWorkerGraphSnapshot(source).snapshot)
    )
    const { renderer, calls } = createSpyRenderer()
    const batches: WorkerDeltaBatch[] = []
    let dirtySignals = 0

    const tracker = trackWorkerGraphDeltas(source, (batch) => batches.push(cloneBatch(batch)), {
      onDirty: () => dirtySignals++
    })

    try {
      const frameA = source.createNode('FRAME', page.id, { x: 10, y: 10, width: 100, height: 100 })
      const frameB = source.createNode('FRAME', page.id, { x: 140, y: 10, width: 100, height: 100 })
      const child = source.createNode('RECTANGLE', frameA.id, {
        x: 5,
        y: 5,
        width: 20,
        height: 20
      })
      expect(dirtySignals).toBeGreaterThan(0)
      await flushMicrotasks()
      expect(batches).toHaveLength(1)

      applyWorkerGraphDelta(mirror, [renderer], batches[0].delta)
      expect(mirror.getNode(page.id)?.childIds).toEqual([frameA.id, frameB.id])
      expect(mirror.getNode(frameA.id)?.childIds).toEqual([child.id])
      expect(mirror.getNode(child.id)?.parentId).toBe(frameA.id)
      expect(calls).toContain(`tileStruct:${child.id}:${frameA.id}`)
      expect(calls).toContain(`pattern:${frameA.id}`)

      // Geometry key triggers invalidateVectorPath + invalidateNodePicture + tileNode.
      calls.length = 0
      source.updateNode(child.id, { cornerRadius: 8 })
      expect(tracker.flush()).toBe(true)
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(mirror.getNode(child.id)?.cornerRadius).toBe(8)
      expect(calls).toContain(`vector:${child.id}`)
      expect(calls).toContain(`picture:${child.id}:cornerRadius`)
      expect(calls).toContain(`tileNode:${child.id}`)

      // Topology key (`isMask`) triggers tileStruct instead of tileNode.
      calls.length = 0
      source.updateNode(child.id, { isMask: true })
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(mirror.getNode(child.id)?.isMask).toBe(true)
      expect(calls).toContain(`tileStruct:${child.id}:${frameA.id}`)
      expect(calls).not.toContain(`tileNode:${child.id}`)

      // Reorder frameB before frameA.
      calls.length = 0
      source.insertChildAt(frameB.id, page.id, 0)
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(mirror.getNode(page.id)?.childIds).toEqual([frameB.id, frameA.id])
      expect(calls).toContain(`tileStruct:${frameB.id}:${page.id}`)

      // Move child out of frameA into frameB, then delete frameA in the same batch: child must survive!
      calls.length = 0
      source.reparentNode(child.id, frameB.id)
      source.deleteNode(frameA.id)
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(mirror.getNode(frameA.id)).toBeUndefined()
      expect(mirror.getNode(child.id)?.parentId).toBe(frameB.id)
      expect(mirror.getNode(frameB.id)?.childIds).toEqual([child.id])
      expect(mirror.getNode(child.id)?.x).toBe(source.getNode(child.id)?.x)
      expect(calls).toContain(`forgetNode:${frameA.id}`)
      expect(calls).toContain(`tileStruct:${child.id}:${frameB.id}`)
      expect(calls).toContain(`tileStruct:${child.id}:${frameA.id}`)
    } finally {
      tracker.stop()
    }
  })

  test('preserves cached nodePicture on transform-only preview and restores exact originals on cancel', () => {
    const source = new SceneGraph()
    const page = source.getPages()[0]
    const rect = source.createNode('RECTANGLE', page.id, {
      x: 20,
      y: 30,
      width: 50,
      height: 40,
      fills: [colorToFill({ r: 1, g: 0, b: 0, a: 1 })]
    })
    const mirror = restoreWorkerGraphSnapshot(
      structuredClone(captureWorkerGraphSnapshot(source).snapshot)
    )
    const { renderer, calls } = createSpyRenderer()
    const batches: WorkerDeltaBatch[] = []
    const tracker = trackWorkerGraphDeltas(source, (batch) => batches.push(cloneBatch(batch)))

    try {
      // Transform-only live preview keeps nodePicture cached.
      source.updateNodePreview(rect.id, { x: 80, y: 95 })
      expect(tracker.flush()).toBe(true)
      const previewDelta = expectDefined(batches.at(-1)).delta
      expect(previewDelta.nodes).toEqual([])
      expect(previewDelta.previews).toHaveLength(1)
      expect(previewDelta.positionPreviewVersion).toBe(source.positionPreviewVersion)

      applyWorkerGraphDelta(mirror, [renderer], previewDelta)
      expect(mirror.getNode(rect.id)?.x).toBe(80)
      expect(mirror.getNode(rect.id)?.y).toBe(95)
      expect(mirror.positionPreviewVersion).toBe(source.positionPreviewVersion)
      expect(calls.some((call) => call.startsWith('picture:'))).toBe(false)
      expect(calls).toContain(`tileNode:${rect.id}`)

      // Non-transform live preview (width) DOES invalidate nodePicture.
      calls.length = 0
      source.updateNodePreview(rect.id, { width: 120 })
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(mirror.getNode(rect.id)?.width).toBe(120)
      expect(calls).toContain(`picture:${rect.id}:width`)

      // Cancel restores exact original transform and size.
      calls.length = 0
      source.updateNodePreview(rect.id, { x: 20, y: 30, width: 50 })
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(mirror.getNode(rect.id)?.x).toBe(20)
      expect(mirror.getNode(rect.id)?.y).toBe(30)
      expect(mirror.getNode(rect.id)?.width).toBe(50)

      // Preview followed by committed update in the same batch promotes to committed invalidation.
      calls.length = 0
      source.updateNodePreview(rect.id, { x: 10 })
      source.updateNode(rect.id, { x: 45 })
      tracker.flush()
      const commitDelta = expectDefined(batches.at(-1)).delta
      expect(commitDelta.previews).toEqual([])
      expect(commitDelta.nodes).toHaveLength(1)
      applyWorkerGraphDelta(mirror, [renderer], commitDelta)
      expect(mirror.getNode(rect.id)?.x).toBe(45)
      expect(calls).toContain(`picture:${rect.id}:x`)
    } finally {
      tracker.stop()
    }
  })

  test('invalidates boolean ancestors on operand edit, preview, and structural change', () => {
    const source = new SceneGraph()
    const page = source.getPages()[0]
    const boolOp = source.createNode('BOOLEAN_OPERATION', page.id, { booleanOperation: 'UNION' })
    const a = source.createNode('RECTANGLE', boolOp.id, { x: 0, y: 0, width: 40, height: 40 })
    const mirror = restoreWorkerGraphSnapshot(
      structuredClone(captureWorkerGraphSnapshot(source).snapshot)
    )
    const { renderer, calls } = createSpyRenderer()
    const batches: WorkerDeltaBatch[] = []
    const tracker = trackWorkerGraphDeltas(source, (batch) => batches.push(cloneBatch(batch)))

    try {
      // Transform-only preview of operand inside boolean invalidates the boolean ancestor.
      source.updateNodePreview(a.id, { x: 12 })
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(calls).toContain(`vector:${boolOp.id}`)
      expect(calls).toContain(`picture:${boolOp.id}`)
      expect(calls.some((call) => call.startsWith(`picture:${a.id}`))).toBe(false)

      // Deleting operand inside boolean invalidates the boolean ancestor.
      calls.length = 0
      source.deleteNode(a.id)
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(calls).toContain(`vector:${boolOp.id}`)
      expect(calls).toContain(`picture:${boolOp.id}`)
      expect(calls).toContain(`forgetNode:${a.id}`)
    } finally {
      tracker.stop()
    }
  })

  test('coalesces layout and import mutations into one microtask batch and captures derived layout and runOutsideEdits', async () => {
    const source = new SceneGraph()
    const page = source.getPages()[0]
    const rectA = source.createNode('RECTANGLE', page.id, { x: 0, y: 0, width: 20, height: 20 })
    const rectB = source.createNode('RECTANGLE', page.id, { x: 0, y: 0, width: 20, height: 20 })
    const mirror = restoreWorkerGraphSnapshot(
      structuredClone(captureWorkerGraphSnapshot(source).snapshot)
    )
    const { renderer } = createSpyRenderer()
    const batches: WorkerDeltaBatch[] = []
    const tracker = trackWorkerGraphDeltas(source, (batch) => batches.push(cloneBatch(batch)))

    try {
      source.withLayoutMutations(() => {
        for (let i = 1; i <= 10; i++) {
          source.updateNode(rectA.id, { x: i * 5 })
          source.updateNode(rectB.id, { y: i * 3 })
        }
      })
      await flushMicrotasks()
      expect(batches).toHaveLength(1)
      applyWorkerGraphDelta(mirror, [renderer], batches[0].delta)
      expect(mirror.getNode(rectA.id)?.x).toBe(50)
      expect(mirror.getNode(rectB.id)?.y).toBe(30)

      source.applyImportedStateDuring(() => {
        for (let i = 0; i < 5; i++) {
          source.createNode('RECTANGLE', page.id, { x: i * 10, y: 0, width: 8, height: 8 })
        }
      })
      await flushMicrotasks()
      expect(batches).toHaveLength(2)
      applyWorkerGraphDelta(mirror, [renderer], batches[1].delta)
      expect(mirror.getNode(page.id)?.childIds).toHaveLength(7)

      // Derived layout MUST still mirror into the render worker.
      source.applyDerivedLayoutDuring(() => {
        source.updateNode(rectA.id, { width: 77 })
      })
      await flushMicrotasks()
      expect(batches).toHaveLength(3)
      applyWorkerGraphDelta(mirror, [renderer], batches[2].delta)
      expect(mirror.getNode(rectA.id)?.width).toBe(77)

      // runOutsideEdits (undo/collab) MUST mirror in causal order without pausing.
      source.runOutsideEdits(() => {
        source.updateNode(rectA.id, { x: 123 })
      })
      source.updateNode(rectA.id, { x: 145 })
      await flushMicrotasks()
      expect(batches).toHaveLength(4)
      applyWorkerGraphDelta(mirror, [renderer], batches[3].delta)
      expect(mirror.getNode(rectA.id)?.x).toBe(145)
    } finally {
      tracker.stop()
    }
  })

  test('syncs variables, variable collections, document settings, direct willChangeNode writes, and redrawNode', () => {
    const source = new SceneGraph()
    const page = source.getPages()[0]
    const rect = source.createNode('RECTANGLE', page.id, { opacity: 1 })
    const mirror = restoreWorkerGraphSnapshot(
      structuredClone(captureWorkerGraphSnapshot(source).snapshot)
    )
    const { renderer, calls } = createSpyRenderer()
    const batches: WorkerDeltaBatch[] = []
    const tracker = trackWorkerGraphDeltas(source, (batch) => batches.push(cloneBatch(batch)))

    try {
      const col = source.createCollection('Colors')
      const modeId = col.defaultModeId
      const variable = source.createVariable('brand', 'COLOR', col.id, {
        r: 0.2,
        g: 0.4,
        b: 0.9,
        a: 1
      })
      source.documentColorSpace = 'display-p3'
      source.documentKind = 'slides'
      source.enabledLibraries.set('lib-1', {
        libraryId: 'lib-1',
        revisionId: 'rev-1',
        enabled: true
      })
      source.willChangeNode(rect)
      rect.opacity = 0.5
      tracker.markRedrawNode(rect.id)

      expect(tracker.flush()).toBe(true)
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)

      expect(mirror.variableCollections.get(col.id)?.name).toBe('Colors')
      expect(mirror.variables.get(variable.id)?.valuesByMode[modeId]).toEqual({
        r: 0.2,
        g: 0.4,
        b: 0.9,
        a: 1
      })
      expect(mirror.documentColorSpace).toBe('display-p3')
      expect(mirror.documentKind).toBe('slides')
      expect(mirror.enabledLibraries.get('lib-1')).toEqual({
        libraryId: 'lib-1',
        revisionId: 'rev-1',
        enabled: true
      })
      expect(mirror.getNode(rect.id)?.opacity).toBe(0.5)
      expect(calls).toContain(`picture:${rect.id}:opacity`)
      expect(calls).toContain(`redraw:${rect.id}`)

      // Delete variable and collection.
      source.removeVariable(variable.id)
      source.removeCollection(col.id)
      expect(tracker.flush()).toBe(true)
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(mirror.variables.has(variable.id)).toBe(false)
      expect(mirror.variableCollections.has(col.id)).toBe(false)

      // No-op flush emits nothing.
      expect(tracker.flush()).toBe(false)

      // Replacing a node with the same ID and a different type in one batch preserves sibling order.
      const first = source.createNode('RECTANGLE', page.id)
      const middle = source.createNode('RECTANGLE', page.id)
      const last = source.createNode('RECTANGLE', page.id)
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)

      source.deleteNode(middle.id)
      source.createNodeWithId(middle.id, 'ELLIPSE', page.id)
      source.insertChildAt(
        middle.id,
        page.id,
        source.getNode(page.id)?.childIds.indexOf(last.id) ?? 0
      )
      tracker.flush()
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)
      expect(mirror.getNode(middle.id)?.type).toBe('ELLIPSE')
      expect(mirror.getNode(page.id)?.childIds).toEqual(source.getNode(page.id)?.childIds)
      expect(mirror.getNode(page.id)?.childIds.indexOf(first.id)).toBeLessThan(
        mirror.getNode(page.id)?.childIds.indexOf(middle.id) ?? -1
      )
      expect(mirror.getNode(page.id)?.childIds.indexOf(middle.id)).toBeLessThan(
        mirror.getNode(page.id)?.childIds.indexOf(last.id) ?? -1
      )
    } finally {
      tracker.stop()
    }
  })

  test('retains direct willChangeNode invalidation when updated or structural events occur in the same batch', () => {
    const source = new SceneGraph()
    const page = source.getPages()[0]
    const frame = source.createNode('FRAME', page.id, {
      x: 0,
      y: 0,
      width: 200,
      height: 120,
      opacity: 1
    })
    const rect = source.createNode('RECTANGLE', frame.id, {
      x: 10,
      y: 10,
      width: 40,
      height: 40,
      opacity: 1
    })
    const mirror = restoreWorkerGraphSnapshot(captureWorkerGraphSnapshot(source).snapshot)
    const { renderer, calls } = createSpyRenderer()
    const batches: WorkerDeltaBatch[] = []
    const tracker = trackWorkerGraphDeltas(source, (batch) => batches.push(batch))

    try {
      // Direct write on rect followed by transform-only updateNode in the same batch.
      source.willChangeNode(rect)
      rect.opacity = 0.25
      source.updateNode(rect.id, { x: 24 })

      // Direct write on frame followed by structural child creation in the same batch.
      source.willChangeNode(frame)
      frame.opacity = 0.4
      source.createNode('ELLIPSE', frame.id, { x: 2, y: 2, width: 10, height: 10 })

      expect(tracker.flush()).toBe(true)
      applyWorkerGraphDelta(mirror, [renderer], expectDefined(batches.at(-1)).delta)

      expect(mirror.getNode(rect.id)?.opacity).toBe(0.25)
      expect(mirror.getNode(rect.id)?.x).toBe(24)
      expect(
        calls.some((call) => call.startsWith(`picture:${rect.id}:`) && call.includes('opacity'))
      ).toBe(true)
      expect(mirror.getNode(frame.id)?.opacity).toBe(0.4)
      expect(
        calls.some((call) => call.startsWith(`picture:${frame.id}:`) && call.includes('opacity'))
      ).toBe(true)
    } finally {
      tracker.stop()
    }
  })

  test('wakes active surfaces on non-render delta revisions while skipping released or context-lost surfaces', () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const doc = { graph, revision: 1 }
    const { renderer } = createSpyRenderer()
    const emptyDelta = {
      nodes: [],
      previews: [],
      removed: [],
      structural: [],
      redrawNodes: [],
      variables: [],
      collections: [],
      images: [],
      removedImages: [],
      forgottenImages: []
    }
    const woken: string[] = []
    const makeSurface = (
      id: string,
      overrides: { released?: boolean; contextLost?: boolean; ackedRevision?: number } = {}
    ) => ({
      id,
      documentId: 'doc-1',
      disposed: false,
      released: overrides.released ?? false,
      contextLost: overrides.contextLost ?? false,
      renderer,
      latestRender: { documentRevision: 1, state: { currentPageId: page.id } },
      lastAck: { documentRevision: overrides.ackedRevision ?? 1 },
      dirty: false
    })

    const active = makeSurface('active')
    const released = makeSurface('released', { released: true })
    const lost = makeSurface('lost', { contextLost: true })

    applyDocumentDeltaToSurfaces(
      doc,
      [active, released, lost],
      { documentId: 'doc-1', documentRevision: 2, delta: emptyDelta },
      (surface) => woken.push(surface.id)
    )

    expect(doc.revision).toBe(2)
    expect(woken).toEqual(['active'])
    expect(active.dirty).toBe(true)
  })
})
