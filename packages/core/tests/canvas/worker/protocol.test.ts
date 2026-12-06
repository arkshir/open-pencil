import { describe, expect, test } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'

import {
  captureWorkerGraphSnapshot,
  captureWorkerRenderState,
  hydrateWorkerRenderState,
  parseWorkerCommand,
  parseWorkerEvent,
  restoreWorkerGraphSnapshot
} from '#core/canvas/worker'
import { createDefaultEditorState } from '#core/editor'

describe('canvas worker protocol and snapshots', () => {
  test('validates well-formed worker commands and events and rejects malformed payloads', () => {
    const command = parseWorkerCommand({
      type: 'bootstrap',
      requestId: 1,
      assets: {
        canvasKitURL: 'https://example.test/canvaskit.wasm',
        bundledFontURLs: { 'InterVariable.ttf': 'https://example.test/InterVariable.ttf' }
      },
      mainTimeOrigin: 1000
    })
    expect(command?.type).toBe('bootstrap')

    expect(parseWorkerCommand(null)).toBeNull()
    expect(parseWorkerCommand({ type: 'bootstrap', requestId: 'bad' })).toBeNull()
    expect(parseWorkerCommand({ type: 'unknown-command' })).toBeNull()

    const ack = parseWorkerEvent({
      type: 'frame-ack',
      surfaceId: 'surface-1',
      pageId: '0:1',
      documentRevision: 2,
      frameSequence: 5,
      renderVersion: 7,
      sceneVersion: 3,
      navigationGeneration: 1,
      drawnView: { panX: 12, panY: -4, zoom: 1.5 },
      tiledSceneCovered: true,
      tiledScenePending: false,
      tiledSceneBackgroundPending: false,
      visibleTileProgress: 4,
      hasPendingWork: false
    })
    expect(ack?.type).toBe('frame-ack')

    expect(
      parseWorkerEvent({ type: 'frame-ack', drawnView: { panX: Number.NaN, panY: 0, zoom: 1 } })
    ).toBeNull()
    expect(
      parseWorkerEvent({ type: 'frame-ack', drawnView: { panX: 0, panY: 0, zoom: 0 } })
    ).toBeNull()
    expect(parseWorkerEvent({ type: 'bogus' })).toBeNull()
  })

  test('copies image buffers when capturing a snapshot so transferring never detaches main-thread bytes', () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const originalBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])
    graph.images.set('img-hash-1', originalBytes)
    const rect = graph.createNode('RECTANGLE', page.id, {
      name: 'Card',
      x: 10,
      y: 20,
      width: 120,
      height: 80,
      fills: [colorToFill({ r: 0.2, g: 0.4, b: 0.8, a: 1 })]
    })

    const { snapshot, transfer } = captureWorkerGraphSnapshot(graph)
    expect(transfer).toHaveLength(1)
    expect(transfer[0]).not.toBe(originalBytes.buffer)

    const cloned = structuredClone(snapshot, { transfer })
    // Main-thread bytes stay attached and intact after transferring the snapshot copy.
    expect(originalBytes.byteLength).toBe(8)
    expect(Array.from(originalBytes)).toEqual([137, 80, 78, 71, 1, 2, 3, 4])

    const validated = parseWorkerCommand({
      type: 'set-document',
      documentId: 'doc-1',
      documentRevision: 1,
      snapshot: cloned
    })
    expect(validated?.type).toBe('set-document')

    const restored = restoreWorkerGraphSnapshot(cloned)
    expect(restored.getNode(rect.id)?.name).toBe('Card')
    expect(Array.from(restored.images.get('img-hash-1') ?? [])).toEqual([
      137, 80, 78, 71, 1, 2, 3, 4
    ])
    expect(restored.documentColorSpace).toBe(graph.documentColorSpace)
    expect(restored.documentKind).toBe(graph.documentKind)
  })

  test('captures a structured-cloneable render state even from presentation views with functions', () => {
    const state = createDefaultEditorState('0:1')
    state.panX = 42
    state.panY = -18
    state.zoom = 2
    state.renderVersion = 9
    state.sceneVersion = 4
    state.canvasVersion = 3
    state.navigation = { phase: 'pan', generation: 6, lastInputAt: 123 }
    state.pageColor = { r: 0.1, g: 0.2, b: 0.3, a: 1 }
    state.rotationPreview = { nodeId: 'n1', angle: 30 }
    state.editingTextId = 't1'
    state.focusedSlideId = 's1'
    state.canvasView = {
      id: 'present',
      scene: () => {
        throw new Error('non-cloneable callback')
      }
    }

    const captured = captureWorkerRenderState(state, {
      viewportWidth: 800,
      viewportHeight: 600,
      dpr: 2,
      showRulers: false,
      interactive: true
    })
    const cloned = structuredClone(captured)
    expect(cloned.view).toEqual({ id: 'edit' })

    const hydrated = hydrateWorkerRenderState(cloned)
    expect(hydrated.currentPageId).toBe('0:1')
    expect(hydrated.panX).toBe(42)
    expect(hydrated.panY).toBe(-18)
    expect(hydrated.zoom).toBe(2)
    expect(hydrated.renderVersion).toBe(9)
    expect(hydrated.sceneVersion).toBe(4)
    expect(hydrated.canvasVersion).toBe(3)
    expect(hydrated.navigation).toEqual({ phase: 'pan', generation: 6, lastInputAt: 123 })
    expect(hydrated.pageColor).toEqual({ r: 0.1, g: 0.2, b: 0.3, a: 1 })
    expect(hydrated.rotationPreview).toEqual({ nodeId: 'n1', angle: 30 })
    expect(hydrated.editingTextId).toBe('t1')
    expect(hydrated.focusedSlideId).toBe('s1')
  })

  test('validates apply-delta commands and rejects malformed delta payloads', () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const rect = graph.createNode('RECTANGLE', page.id, { x: 10, y: 20 })
    const variable = graph.createVariable('accent', 'COLOR', graph.createCollection('Theme').id)

    const parsed = parseWorkerCommand({
      type: 'apply-delta',
      documentId: 'doc-1',
      documentRevision: 2,
      delta: {
        nodes: [{ node: rect, changedKeys: ['x', 'y'] }],
        previews: [{ id: rect.id, changes: { x: 32 }, editedFields: ['x'] }],
        removed: ['deleted-1'],
        structural: [{ nodeId: rect.id, parentId: page.id }],
        redrawNodes: [rect.id],
        variables: [
          [variable.id, variable],
          ['removed-var', null]
        ],
        collections: [['removed-col', null]],
        images: [['hash-1', new Uint8Array([1, 2, 3])]],
        removedImages: ['old-hash'],
        forgottenImages: ['hash-1'],
        settings: { colorSpace: 'display-p3', kind: 'design', libraries: [] },
        positionPreviewVersion: 3
      }
    })
    expect(parsed?.type).toBe('apply-delta')
    if (parsed?.type === 'apply-delta') {
      expect(parsed.delta.nodes).toHaveLength(1)
      expect(parsed.delta.previews).toEqual([
        { id: rect.id, changes: { x: 32 }, editedFields: ['x'] }
      ])
      expect(parsed.delta.positionPreviewVersion).toBe(3)
    }

    expect(
      parseWorkerCommand({
        type: 'apply-delta',
        documentId: 'doc-1',
        documentRevision: -1,
        delta: {}
      })
    ).toBeNull()
    expect(
      parseWorkerCommand({
        type: 'apply-delta',
        documentId: 'doc-1',
        documentRevision: 2,
        delta: { nodes: [{ node: 'not-a-node' }] }
      })
    ).toBeNull()
    expect(
      parseWorkerCommand({
        type: 'apply-delta',
        documentId: 'doc-1',
        documentRevision: 2,
        delta: {
          nodes: [],
          previews: [],
          removed: [],
          structural: [],
          redrawNodes: [],
          variables: [],
          collections: [],
          images: [['bad', [1, 2, 3]]],
          removedImages: [],
          forgottenImages: []
        }
      })
    ).toBeNull()
  })

  test('validates sync-fonts, update-blocked-nodes, and set-document blockedNodeIds while rejecting malformed font payloads', () => {
    const syncFonts = parseWorkerCommand({
      type: 'sync-fonts',
      update: {
        files: [{ fileId: 1, data: new ArrayBuffer(8) }],
        faces: [
          {
            family: 'Inter',
            style: 'Regular',
            fileId: 1,
            source: 'bundled',
            inferred: false,
            familyReplaced: false,
            shards: [{ fileId: 1, replaced: false, order: 0 }]
          }
        ],
        missingFaces: [{ family: 'Missing', style: 'Bold' }],
        cjkFallbackFamilies: ['Noto Sans SC'],
        arabicFallbackFamilies: ['Noto Naskh Arabic']
      }
    })
    expect(syncFonts?.type).toBe('sync-fonts')

    expect(
      parseWorkerCommand({
        type: 'sync-fonts',
        update: { files: [{ fileId: -1, data: new ArrayBuffer(8) }], faces: [] }
      })
    ).toBeNull()
    expect(
      parseWorkerCommand({
        type: 'sync-fonts',
        update: { files: [{ fileId: 1, data: 'not-a-buffer' }], faces: [] }
      })
    ).toBeNull()
    expect(
      parseWorkerCommand({
        type: 'sync-fonts',
        update: {
          files: [],
          faces: [
            {
              family: 'Inter',
              style: 'Regular',
              fileId: 1,
              source: 'bogus-source',
              inferred: false,
              familyReplaced: false,
              shards: []
            }
          ]
        }
      })
    ).toBeNull()

    const blocked = parseWorkerCommand({
      type: 'update-blocked-nodes',
      documentId: 'doc-1',
      documentRevision: 3,
      block: ['n1'],
      unblock: ['n2']
    })
    expect(blocked?.type).toBe('update-blocked-nodes')
    expect(
      parseWorkerCommand({
        type: 'update-blocked-nodes',
        documentId: 'doc-1',
        documentRevision: -1,
        block: [],
        unblock: []
      })
    ).toBeNull()

    const graph = new SceneGraph()
    const { snapshot } = captureWorkerGraphSnapshot(graph)
    const setDoc = parseWorkerCommand({
      type: 'set-document',
      documentId: 'doc-1',
      documentRevision: 1,
      snapshot,
      blockedNodeIds: ['t1', 't2']
    })
    expect(setDoc?.type).toBe('set-document')
    if (setDoc?.type === 'set-document') {
      expect(setDoc.blockedNodeIds).toEqual(['t1', 't2'])
    }
  })
})
