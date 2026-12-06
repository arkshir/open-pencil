import { describe, expect, test } from 'bun:test'

import { createRemoteSceneRenderer, type WorkerFrameAck } from '#core/canvas/worker'
import { isLocalCanvasRenderer } from '#core/editor'

function makeAck(overrides: Partial<WorkerFrameAck> = {}): WorkerFrameAck {
  return {
    type: 'frame-ack',
    surfaceId: 'surface-1',
    pageId: '0:1',
    documentRevision: 1,
    frameSequence: 1,
    renderVersion: 1,
    sceneVersion: 1,
    navigationGeneration: 0,
    drawnView: { panX: 0, panY: 0, zoom: 1 },
    tiledSceneCovered: true,
    tiledScenePending: false,
    tiledSceneBackgroundPending: false,
    visibleTileProgress: 1,
    hasPendingWork: false,
    ...overrides
  }
}

describe('remote scene renderer handle', () => {
  test('is recognized as non-local and tracks in-flight revisions and navigation generations', () => {
    const profilerChanges: boolean[] = []
    const handle = createRemoteSceneRenderer({
      surfaceId: 'surface-1',
      onProfilerVisibilityChange: (visible) => profilerChanges.push(visible)
    })

    expect(isLocalCanvasRenderer(handle)).toBe(false)
    expect(handle.tracksSceneSettlement).toBe(true)
    expect(handle.pageId).toBeNull()
    expect(handle.tiledSceneCovered).toBe(false)
    expect(handle.tiledScenePending).toBe(false)

    handle.markRevisionSent(1)
    handle.markFrameSent({
      documentRevision: 1,
      frameSequence: 1,
      navigationGeneration: 0,
      pageId: '0:1'
    })
    expect(handle.pageId).toBe('0:1')
    expect(handle.tiledSceneCovered).toBe(false)
    expect(handle.tiledScenePending).toBe(true)
    expect(handle.tiledScene.hasPendingWork()).toBe(true)

    // Matching ack settles the renderer.
    expect(handle.applyFrameAck(makeAck())).toBe(true)
    expect(handle.tiledSceneCovered).toBe(true)
    expect(handle.tiledScenePending).toBe(false)
    expect(handle.tiledScene.hasPendingWork()).toBe(false)
    expect(handle.tiledScene.visibleTileProgress).toBe(1)

    // A local invalidation marks pending synchronously before the revision message is even sent.
    handle.tiledScene.invalidateNode('n1')
    expect(handle.tiledScenePending).toBe(true)
    expect(handle.tiledSceneCovered).toBe(false)
    expect(handle.tiledScene.hasPendingWork()).toBe(true)

    // Sending revision 2 keeps settlement blocked even if a stale revision-1 ack arrives.
    handle.markRevisionSent(2)
    expect(handle.applyFrameAck(makeAck({ documentRevision: 1, frameSequence: 1 }))).toBe(false)
    expect(handle.tiledScenePending).toBe(true)
    expect(handle.tiledSceneCovered).toBe(false)

    handle.markFrameSent({
      documentRevision: 2,
      frameSequence: 2,
      navigationGeneration: 1,
      pageId: '0:1'
    })
    // Mid-pan: revision 2, older nav generation 0 ack updates drawnView (accepted) but stays unsettled.
    expect(
      handle.applyFrameAck(
        makeAck({
          documentRevision: 2,
          frameSequence: 1,
          navigationGeneration: 0,
          tiledSceneCovered: true,
          tiledScenePending: false
        })
      )
    ).toBe(true)
    expect(handle.tiledSceneCovered).toBe(false)
    expect(handle.tiledScenePending).toBe(true)
    expect(handle.tiledScene.hasPendingWork()).toBe(true)

    // Ack for nav generation 1 and frameSequence 2 settles it.
    expect(
      handle.applyFrameAck(
        makeAck({
          documentRevision: 2,
          frameSequence: 2,
          navigationGeneration: 1,
          visibleTileProgress: 3
        })
      )
    ).toBe(true)
    expect(handle.tiledSceneCovered).toBe(true)
    expect(handle.tiledScenePending).toBe(false)
    expect(handle.tiledScene.hasPendingWork()).toBe(false)
    expect(handle.tiledScene.visibleTileProgress).toBe(3)

    handle.profiler.setVisible(true)
    expect(handle.profiler.hudVisible).toBe(true)
    expect(profilerChanges).toEqual([true])
  })

  test('rejects stale acks from other surfaces, superseded pages, or out-of-order sequences while accepting autonomous continuation acks', () => {
    const handle = createRemoteSceneRenderer({ surfaceId: 'surface-a' })
    handle.markRevisionSent(2)
    handle.markFrameSent({
      documentRevision: 2,
      frameSequence: 4,
      navigationGeneration: 3,
      pageId: 'page-2'
    })

    // Wrong surface
    expect(
      handle.applyFrameAck(
        makeAck({
          surfaceId: 'surface-b',
          pageId: 'page-2',
          documentRevision: 2,
          frameSequence: 4,
          navigationGeneration: 3
        })
      )
    ).toBe(false)

    // Superseded page
    expect(
      handle.applyFrameAck(
        makeAck({
          surfaceId: 'surface-a',
          pageId: 'page-1',
          documentRevision: 2,
          frameSequence: 4,
          navigationGeneration: 3
        })
      )
    ).toBe(false)

    // Initial partial ack for current frame (still rasterizing tiles in worker rAF)
    expect(
      handle.applyFrameAck(
        makeAck({
          surfaceId: 'surface-a',
          pageId: 'page-2',
          documentRevision: 2,
          frameSequence: 4,
          navigationGeneration: 3,
          tiledSceneCovered: false,
          tiledScenePending: true,
          tiledSceneBackgroundPending: true,
          visibleTileProgress: 2,
          hasPendingWork: true
        })
      )
    ).toBe(true)
    expect(handle.tiledSceneCovered).toBe(false)
    expect(handle.tiledScenePending).toBe(true)
    expect(handle.tiledSceneBackgroundPending).toBe(true)

    // Out-of-order older frameSequence / navigationGeneration rejected
    expect(
      handle.applyFrameAck(
        makeAck({
          surfaceId: 'surface-a',
          pageId: 'page-2',
          documentRevision: 2,
          frameSequence: 3,
          navigationGeneration: 3
        })
      )
    ).toBe(false)
    expect(
      handle.applyFrameAck(
        makeAck({
          surfaceId: 'surface-a',
          pageId: 'page-2',
          documentRevision: 2,
          frameSequence: 9,
          navigationGeneration: 2
        })
      )
    ).toBe(false)

    // Autonomous continuation ack with the SAME (documentRevision, navigationGeneration, frameSequence) is accepted!
    expect(
      handle.applyFrameAck(
        makeAck({
          surfaceId: 'surface-a',
          pageId: 'page-2',
          documentRevision: 2,
          frameSequence: 4,
          navigationGeneration: 3,
          tiledSceneCovered: true,
          tiledScenePending: false,
          tiledSceneBackgroundPending: false,
          visibleTileProgress: 5,
          hasPendingWork: false
        })
      )
    ).toBe(true)
    expect(handle.tiledSceneCovered).toBe(true)
    expect(handle.tiledScenePending).toBe(false)
    expect(handle.tiledSceneBackgroundPending).toBe(false)
    expect(handle.tiledScene.visibleTileProgress).toBe(5)
  })
})
