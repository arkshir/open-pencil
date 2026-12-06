import { describe, expect, test } from 'bun:test'

import {
  openParityHarness,
  PARITY_DPR,
  PARITY_HEIGHT,
  PARITY_WIDTH
} from '#core-tests/helpers/canvas/parity-harness'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import {
  applyWorkerGraphDelta,
  captureWorkerGraphSnapshot,
  restoreWorkerGraphSnapshot,
  trackWorkerGraphDeltas,
  type WorkerGraphDelta
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'

const ck = await getCanvasKit()

/** Brief settle window confirming paused interactive previews do not spin worker rAF ticks. */
const PAUSED_PREVIEW_SETTLE_MS = 25

describe('canvas worker incremental delta loopback parity', () => {
  test('streams apply-delta (never set-document) across create, update, reparent, reorder, and delete with pixel parity', async () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const editor = createEditor({ graph })
    editor.state.pageColor = { r: 0.96, g: 0.96, b: 0.98, a: 1 }

    const harness = await openParityHarness(ck, editor)
    try {
      await harness.settleAndAssertParity('initial empty page')
      expect(harness.commandsOfType('set-document')).toHaveLength(1)

      const frameA = graph.createNode('FRAME', page.id, {
        x: 10,
        y: 10,
        width: 60,
        height: 60,
        clipsContent: true,
        fills: [colorToFill({ r: 0.85, g: 0.88, b: 0.95, a: 1 })]
      })
      const frameB = graph.createNode('FRAME', page.id, {
        x: 45,
        y: 25,
        width: 70,
        height: 70,
        fills: [colorToFill({ r: 0.2, g: 0.65, b: 0.45, a: 1 })]
      })
      const box = graph.createNode('RECTANGLE', frameA.id, {
        x: 12,
        y: 12,
        width: 36,
        height: 36,
        fills: [colorToFill({ r: 0.9, g: 0.2, b: 0.2, a: 1 })]
      })
      await harness.settleAndAssertParity('after create')

      graph.updateNode(box.id, {
        cornerRadius: 10,
        fills: [colorToFill({ r: 0.95, g: 0.65, b: 0.1, a: 1 })]
      })
      await harness.settleAndAssertParity('after update')

      // Reorder frameA above frameB so overlap switches.
      graph.insertChildAt(frameA.id, page.id, 1)
      await harness.settleAndAssertParity('after reorder')

      // Reparent box from frameA into frameB preserving world placement.
      graph.reparentNode(box.id, frameB.id)
      await harness.settleAndAssertParity('after reparent')

      // Delete frameA leaving frameB and reparented box intact.
      graph.deleteNode(frameA.id)
      await harness.settleAndAssertParity('after delete')

      expect(harness.commandsOfType('set-document')).toHaveLength(1)
      const deltas = harness.commandsOfType('apply-delta')
      expect(deltas.length).toBeGreaterThanOrEqual(5)
      const revisions = deltas.map((entry) => entry.command.documentRevision)
      for (let i = 1; i < revisions.length; i++) {
        expect(revisions[i]).toBeGreaterThan(revisions[i - 1])
      }
    } finally {
      harness.dispose()
    }
  })

  test('mirrors undo/redo and runOutsideEdits / applyPeerChangesDuring in causal order with pixel parity', async () => {
    const editor = createEditor()
    editor.state.pageColor = { r: 0.94, g: 0.95, b: 0.97, a: 1 }
    const harness = await openParityHarness(ck, editor)

    try {
      await harness.settleAndAssertParity('initial')

      const id = editor.createShape('RECTANGLE', 14, 18, 48, 36)
      editor.updateNodeWithUndo(
        id,
        { fills: [colorToFill({ r: 0.85, g: 0.2, b: 0.3, a: 1 })] },
        'Recolor'
      )
      const afterCreateAndColor = await harness.settleAndAssertParity('created + colored')

      editor.updateNodeWithUndo(id, { x: 76, y: 42 }, 'Move')
      await harness.settleAndAssertParity('moved')

      editor.undoAction()
      const afterUndoMove = await harness.settleAndAssertParity('undo move')
      expect(afterUndoMove).toEqual(afterCreateAndColor)

      editor.redoAction()
      await harness.settleAndAssertParity('redo move')

      editor.select([id])
      editor.deleteSelected()
      await harness.settleAndAssertParity('deleted')

      editor.undoAction()
      await harness.settleAndAssertParity('undo delete')

      const pageId = editor.state.currentPageId
      editor.graph.applyPeerChangesDuring(() => {
        editor.graph.createNode('ELLIPSE', pageId, {
          x: 20,
          y: 62,
          width: 44,
          height: 36,
          fills: [colorToFill({ r: 0.15, g: 0.45, b: 0.9, a: 1 })]
        })
        editor.graph.updateNode(id, { x: 90 })
      })
      editor.graph.runOutsideEdits(() => {
        editor.graph.updateNode(id, { y: 12 })
      })
      editor.graph.updateNode(id, { x: 102 })
      await harness.settleAndAssertParity('after peer and outside edits')

      expect(harness.commandsOfType('set-document')).toHaveLength(1)
    } finally {
      harness.dispose()
    }
  })

  test('streams live previews with cached nodePicture retention on transform-only drag and exact cancel/commit parity', async () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const rect = graph.createNode('RECTANGLE', page.id, {
      x: 16,
      y: 20,
      width: 48,
      height: 36,
      fills: [colorToFill({ r: 0.2, g: 0.4, b: 0.92, a: 1 })],
      effects: [
        {
          type: 'DROP_SHADOW',
          color: { r: 0, g: 0, b: 0, a: 0.35 },
          offset: { x: 2, y: 4 },
          radius: 6,
          spread: 0,
          visible: true
        }
      ]
    })
    const originalEditedFields = [...rect.source.editedFields]
    const editor = createEditor({ graph })
    editor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    const picSurface = expectDefined(ck.MakeSurface(PARITY_WIDTH, PARITY_HEIGHT), 'pic surface')
    const picRenderer = new SkiaRenderer(ck, picSurface)
    const mirror = restoreWorkerGraphSnapshot(
      structuredClone(captureWorkerGraphSnapshot(graph).snapshot)
    )
    const capturedDeltas: WorkerGraphDelta[] = []
    const localTracker = trackWorkerGraphDeltas(graph, ({ delta }) =>
      capturedDeltas.push(structuredClone(delta))
    )
    try {
      await picRenderer.loadFonts()
      picRenderer.renderFromEditorState(
        editor.state,
        mirror,
        null,
        PARITY_WIDTH,
        PARITY_HEIGHT,
        false,
        'scene',
        false,
        PARITY_DPR
      )
      const cachedBefore = expectDefined(
        picRenderer.nodePictures.get(rect.id)?.at(1)?.picture,
        'cached shadow node picture'
      )

      const harness = await openParityHarness(ck, editor)
      try {
        const baselinePixels = await harness.settleAndAssertParity('baseline before preview')

        const preview = editor.beginNodePreview('Drag card')
        preview.update(rect.id, { x: 84, y: 52 })
        expect(localTracker.flush()).toBe(true)
        applyWorkerGraphDelta(mirror, [picRenderer], expectDefined(capturedDeltas.at(-1)))
        expect(picRenderer.nodePictures.get(rect.id)?.at(1)?.picture).toBe(cachedBefore)

        const draggedPixels = await harness.settleAndAssertParity('transform-only preview')
        expect(draggedPixels).not.toEqual(baselinePixels)

        // Pausing mid-drag does not spin autonomous frame-acks while interactive mode defers tile sync.
        const ackCountWhilePaused = harness.acks.length
        await sleep(PAUSED_PREVIEW_SETTLE_MS)
        expect(harness.acks.length).toBe(ackCountWhilePaused)

        const lastDelta = expectDefined(harness.commandsOfType('apply-delta').at(-1)).command.delta
        expect(lastDelta.nodes).toEqual([])
        expect(lastDelta.previews).toHaveLength(1)

        // Non-transform preview updates size and invalidates nodePicture.
        preview.update(rect.id, { width: 64 })
        expect(localTracker.flush()).toBe(true)
        applyWorkerGraphDelta(mirror, [picRenderer], expectDefined(capturedDeltas.at(-1)))
        expect(picRenderer.nodePictures.get(rect.id)).toBeUndefined()
        await harness.settleAndAssertParity('resize preview')

        // Cancel restores exact original pixels and source.editedFields.
        preview.cancel()
        expect(localTracker.flush()).toBe(true)
        applyWorkerGraphDelta(mirror, [picRenderer], expectDefined(capturedDeltas.at(-1)))
        expect(mirror.getNode(rect.id)?.x).toBe(16)
        expect(mirror.getNode(rect.id)?.y).toBe(20)
        expect(mirror.getNode(rect.id)?.width).toBe(48)
        expect(mirror.getNode(rect.id)?.source.editedFields).toEqual(originalEditedFields)

        const cancelledPixels = await harness.settleAndAssertParity('cancelled preview')
        expect(cancelledPixels).toEqual(baselinePixels)

        const commitPreview = editor.beginNodePreview('Commit move')
        commitPreview.update(rect.id, { x: 64, y: 38 })
        await harness.settleAndAssertParity('before commit')
        commitPreview.commit()
        await harness.settleAndAssertParity('after commit')
        editor.undoAction()
        const undonePixels = await harness.settleAndAssertParity('after undo commit')
        expect(undonePixels).toEqual(baselinePixels)

        expect(harness.commandsOfType('set-document')).toHaveLength(1)
      } finally {
        harness.dispose()
      }
    } finally {
      localTracker.stop()
      picRenderer.destroy()
    }
  })

  test('maintains pixel parity across boolean operations, masks, and pattern fill targets', async () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]

    const boolOp = graph.createNode('BOOLEAN_OPERATION', page.id, {
      x: 8,
      y: 8,
      width: 50,
      height: 50,
      booleanOperation: 'SUBTRACT',
      fills: [colorToFill({ r: 0.85, g: 0.2, b: 0.25, a: 1 })]
    })
    graph.createNode('RECTANGLE', boolOp.id, { x: 0, y: 0, width: 46, height: 46 })
    const hole = graph.createNode('ELLIPSE', boolOp.id, { x: 10, y: 10, width: 22, height: 22 })

    const maskGroup = graph.createNode('FRAME', page.id, {
      x: 68,
      y: 8,
      width: 44,
      height: 44,
      fills: []
    })
    const maskShape = graph.createNode('ELLIPSE', maskGroup.id, {
      x: 2,
      y: 2,
      width: 36,
      height: 36,
      isMask: true,
      fills: [colorToFill({ r: 0, g: 0, b: 0, a: 1 })]
    })
    const maskedFill = graph.createNode('RECTANGLE', maskGroup.id, {
      x: 0,
      y: 0,
      width: 44,
      height: 44,
      fills: [colorToFill({ r: 0.15, g: 0.55, b: 0.9, a: 1 })]
    })

    const patternSource = graph.createNode('FRAME', page.id, {
      x: 8,
      y: 70,
      width: 16,
      height: 16,
      fills: [colorToFill({ r: 0.95, g: 0.95, b: 0.2, a: 1 })]
    })
    const patternDot = graph.createNode('RECTANGLE', patternSource.id, {
      x: 2,
      y: 2,
      width: 8,
      height: 8,
      fills: [colorToFill({ r: 0.1, g: 0.1, b: 0.1, a: 1 })]
    })
    graph.createNode('RECTANGLE', page.id, {
      x: 40,
      y: 66,
      width: 96,
      height: 40,
      fills: [
        {
          type: 'PATTERN',
          sourceNodeId: patternSource.id,
          scale: 1,
          patternSpacing: { x: 0, y: 0 },
          patternTileType: 'RECTANGULAR',
          horizontalAlignment: 'START',
          verticalAlignment: 'START',
          color: { r: 0, g: 0, b: 0, a: 1 },
          opacity: 1,
          visible: true
        }
      ]
    })

    const editor = createEditor({ graph })
    editor.state.pageColor = { r: 0.98, g: 0.98, b: 0.98, a: 1 }
    const harness = await openParityHarness(ck, editor)

    try {
      await harness.settleAndAssertParity('initial bool/mask/pattern')

      graph.updateNodePreview(hole.id, { x: 20, y: 18 })
      await harness.settleAndAssertParity('boolean operand preview')
      graph.updateNode(hole.id, { x: 4, y: 20, width: 28, height: 18 })
      await harness.settleAndAssertParity('boolean operand updated')
      graph.deleteNode(hole.id)
      await harness.settleAndAssertParity('boolean operand deleted')

      graph.updateNode(maskShape.id, { isMask: false })
      await harness.settleAndAssertParity('mask disabled')
      graph.updateNode(maskShape.id, { isMask: true })
      graph.insertChildAt(maskedFill.id, maskGroup.id, 0)
      await harness.settleAndAssertParity('mask sibling reordered')
      graph.insertChildAt(maskedFill.id, maskGroup.id, 1)
      graph.updateNode(maskShape.id, { visible: false })
      await harness.settleAndAssertParity('mask hidden')

      graph.updateNode(patternDot.id, {
        fills: [colorToFill({ r: 0.9, g: 0.1, b: 0.6, a: 1 })]
      })
      await harness.settleAndAssertParity('pattern child recolored')
      graph.deleteNode(patternDot.id)
      await harness.settleAndAssertParity('pattern child deleted')
      graph.deleteNode(patternSource.id)
      await harness.settleAndAssertParity('pattern source deleted')

      expect(harness.commandsOfType('set-document')).toHaveLength(1)
    } finally {
      harness.dispose()
    }
  })
})
