import { describe, expect, test } from 'bun:test'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair,
  makeTestPNG,
  readSurfaceRGBA
} from '#core-tests/helpers/canvas/worker-loopback'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  type WorkerFrameAck,
  type WorkerRuntimeAssets
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'

const ck = await getCanvasKit()

async function renderLocalScene(
  editor: ReturnType<typeof createEditor>,
  width: number,
  height: number,
  dpr: number
): Promise<Uint8Array> {
  const pixelWidth = Math.round(width * dpr)
  const pixelHeight = Math.round(height * dpr)
  const surface = expectDefined(ck.MakeSurface(pixelWidth, pixelHeight), 'local surface')
  const renderer = new SkiaRenderer(ck, surface)
  try {
    await renderer.loadFonts()
    for (let attempt = 0; attempt < 20; attempt++) {
      renderer.renderFromEditorState(
        editor.state,
        editor.graph,
        null,
        width,
        height,
        false,
        'scene',
        false,
        dpr
      )
      if (renderer.tiledSceneCovered && !renderer.tiledScenePending) break
    }
    expect(renderer.tiledSceneCovered).toBe(true)
    return readSurfaceRGBA(ck, surface, pixelWidth, pixelHeight)
  } finally {
    renderer.destroy()
  }
}

function buildSceneWithImageAndText(pngBytes: Uint8Array): SceneGraph {
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  graph.images.set('img-1', pngBytes)
  graph.createNode('RECTANGLE', page.id, {
    x: 12,
    y: 16,
    width: 60,
    height: 44,
    fills: [colorToFill({ r: 0.9, g: 0.25, b: 0.2, a: 1 })]
  })
  graph.createNode('RECTANGLE', page.id, {
    x: 84,
    y: 16,
    width: 40,
    height: 40,
    fills: [
      {
        type: 'IMAGE',
        imageHash: 'img-1',
        imageScaleMode: 'FILL',
        color: { r: 0, g: 0, b: 0, a: 1 },
        opacity: 1,
        visible: true
      }
    ]
  })
  graph.createNode('TEXT', page.id, {
    x: 12,
    y: 72,
    width: 120,
    height: 24,
    text: 'Worker',
    fontFamily: 'Inter',
    fontWeight: 400,
    fontSize: 16,
    fills: [colorToFill({ r: 0.1, g: 0.1, b: 0.15, a: 1 })]
  })
  return graph
}

/** Polling slice while awaiting asynchronous microtask/timer loopback frames in tests. */
const LOOPBACK_POLL_MS = 5
/** Brief wait verifying rejected stale acks stay dropped across queued microtasks. */
const STALE_ACK_SETTLE_MS = 15

async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
  for (let ticks = 0; ticks <= 200; ticks++) {
    if (predicate()) return
    await sleep(LOOPBACK_POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

describe('canvas worker full structuredClone loopback', () => {
  test('matches local SkiaRenderer pixel-for-pixel on initial snapshot, edits, and graph:replaced without detaching images', async () => {
    const pngBytes = makeTestPNG(ck)
    const pngSnapshot = pngBytes.slice()
    const editor = createEditor({ graph: buildSceneWithImageAndText(pngBytes) })
    editor.state.pageColor = { r: 0.96, g: 0.96, b: 0.98, a: 1 }
    editor.state.panX = 4
    editor.state.panY = 2
    editor.state.zoom = 1

    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const receivedAssets: WorkerRuntimeAssets[] = []
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: (assets) => {
        receivedAssets.push(assets)
        return Promise.resolve(ck)
      }
    })

    const forwardedAssets: WorkerRuntimeAssets = {
      canvasKitURL: 'https://app.test/assets/canvaskit.wasm',
      bundledFontURLs: { 'InterVariable.ttf': 'https://app.test/assets/InterVariable.ttf' }
    }
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: forwardedAssets
    })
    const acks: WorkerFrameAck[] = []
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-1',
      surfaceId: 'surface-1',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onFrameAck: (ack) => acks.push(ack)
    })

    try {
      await host.bootstrap()
      expect(receivedAssets).toEqual([forwardedAssets])

      const width = 160
      const height = 120
      const dpr = 1

      controller.syncInitialDocument()
      await controller.attach({
        canvas: null,
        width,
        height,
        dpr,
        documentColorSpace: editor.graph.documentColorSpace,
        wideGamutDisplay: false
      })
      expect(editor.canvasRenderers).toContain(controller.remoteRenderer)
      expect(editor.renderer).toBeNull()

      controller.sendFrame(width, height, dpr)
      await waitForCondition(
        () =>
          controller.remoteRenderer.tiledSceneCovered &&
          !controller.remoteRenderer.tiledScenePending &&
          !controller.remoteRenderer.tiledScene.hasPendingWork(),
        'initial worker settlement'
      )

      // Main-thread image bytes were never detached by Transferable cloning.
      expect(editor.graph.images.get('img-1')).toEqual(pngSnapshot)
      expect(acks.at(-1)?.drawnView).toEqual({ panX: 4, panY: 2, zoom: 1 })

      const workerPixels = readSurfaceRGBA(
        ck,
        expectDefined(surfaces.getLatestSurface(), 'worker surface'),
        width,
        height
      )
      const localPixels = await renderLocalScene(editor, width, height, dpr)
      expect(workerPixels).toEqual(localPixels)

      // Replace the entire graph (`graph:replaced`) and verify full resync pixel parity.
      const nextGraph = new SceneGraph()
      const nextPage = nextGraph.getPages()[0]
      nextGraph.createNode('ELLIPSE', nextPage.id, {
        x: 30,
        y: 20,
        width: 90,
        height: 70,
        fills: [colorToFill({ r: 0.15, g: 0.55, b: 0.92, a: 1 })]
      })
      editor.replaceGraph(nextGraph)
      editor.state.pageColor = { r: 0.12, g: 0.14, b: 0.18, a: 1 }
      controller.sendFrame(width, height, dpr)

      const replacedRev = controller.remoteRenderer.latestSentRevision
      await waitForCondition(
        () =>
          controller.remoteRenderer.ackedRevision >= replacedRev &&
          controller.remoteRenderer.tiledSceneCovered &&
          !controller.remoteRenderer.tiledScenePending,
        'graph:replaced settlement'
      )

      const replacedWorkerPixels = readSurfaceRGBA(
        ck,
        expectDefined(surfaces.getLatestSurface(), 'worker surface after replace'),
        width,
        height
      )
      const replacedLocalPixels = await renderLocalScene(editor, width, height, dpr)
      expect(replacedWorkerPixels).toEqual(replacedLocalPixels)

      // In-place edit (sceneVersion bump) triggers snapshot resync and repaints with parity.
      editor.createShape('RECTANGLE', 5, 5, 24, 24)
      editor.state.sceneVersion++
      editor.state.canvasVersion++
      editor.state.renderVersion++
      controller.sendFrame(width, height, dpr)

      const editedRev = controller.remoteRenderer.latestSentRevision
      expect(editedRev).toBeGreaterThan(replacedRev)
      await waitForCondition(
        () =>
          controller.remoteRenderer.ackedRevision >= editedRev &&
          controller.remoteRenderer.tiledSceneCovered &&
          !controller.remoteRenderer.tiledScenePending,
        'in-place edit settlement'
      )

      const editedWorkerPixels = readSurfaceRGBA(
        ck,
        expectDefined(surfaces.getLatestSurface(), 'worker surface after edit'),
        width,
        height
      )
      const editedLocalPixels = await renderLocalScene(editor, width, height, dpr)
      expect(editedWorkerPixels).toEqual(editedLocalPixels)

      // Release and restore (as under Vue <KeepAlive>) recreates surface cleanly without leaking.
      controller.release()
      expect(editor.canvasRenderers).not.toContain(controller.remoteRenderer)
      await controller.restore({
        width,
        height,
        dpr,
        documentColorSpace: editor.graph.documentColorSpace,
        wideGamutDisplay: false
      })
      expect(editor.canvasRenderers).toContain(controller.remoteRenderer)
      controller.sendFrame(width, height, dpr)
      await waitForCondition(
        () =>
          controller.remoteRenderer.tiledSceneCovered &&
          !controller.remoteRenderer.tiledScenePending,
        'restored surface settlement'
      )
    } finally {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })

  test('discards stale acks and keeps settlement unsettled while a revision or navigation is in flight', async () => {
    const editor = createEditor()
    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(ck)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const acceptedAcks: WorkerFrameAck[] = []
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-stale',
      surfaceId: 'surface-stale',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onFrameAck: (ack) => acceptedAcks.push(ack)
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      await controller.attach({
        canvas: null,
        width: 100,
        height: 100,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })

      controller.sendFrame(100, 100, 1)
      await waitForCondition(
        () => controller.remoteRenderer.tiledSceneCovered,
        'initial frame settled'
      )
      const baselineAck = expectDefined(acceptedAcks.at(-1), 'baseline ack')

      // Pause worker replies while sending a new revision so it stays in flight.
      pair.pauseWorkerEvents()
      const replacement = new SceneGraph()
      editor.replaceGraph(replacement)
      editor.state.navigation = { phase: 'pan', generation: 4, lastInputAt: 10 }
      controller.sendFrame(100, 100, 1)

      expect(controller.remoteRenderer.tiledScenePending).toBe(true)
      expect(controller.remoteRenderer.tiledSceneCovered).toBe(false)
      expect(controller.remoteRenderer.tiledScene.hasPendingWork()).toBe(true)

      const countBeforeStale = acceptedAcks.length
      // Inject stale pre-edit revision ack, wrong surface ack, and wrong page ack.
      pair.injectWorkerEvent({ ...baselineAck, tiledSceneCovered: true, tiledScenePending: false })
      pair.injectWorkerEvent({
        ...baselineAck,
        surfaceId: 'other-surface',
        documentRevision: controller.remoteRenderer.latestSentRevision
      })
      pair.injectWorkerEvent({
        ...baselineAck,
        pageId: 'non-existent-page',
        documentRevision: controller.remoteRenderer.latestSentRevision
      })
      await sleep(STALE_ACK_SETTLE_MS)

      expect(acceptedAcks).toHaveLength(countBeforeStale)
      expect(controller.remoteRenderer.tiledScenePending).toBe(true)
      expect(controller.remoteRenderer.tiledSceneCovered).toBe(false)

      // Release worker replies — now the current revision and navigation generation settle.
      pair.releaseWorkerEvents()
      await waitForCondition(
        () =>
          controller.remoteRenderer.tiledSceneCovered &&
          !controller.remoteRenderer.tiledScenePending &&
          controller.remoteRenderer.ackedNavigationGeneration === 4,
        'post-release settlement'
      )
    } finally {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })

  test('rejects pre-transfer bootstrap cleanly and terminates the worker when CanvasKit fails to boot', async () => {
    const pair = createStructuredClonePortPair()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      loadCanvasKit: () => Promise.reject(new Error('wasm 404'))
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: 'https://app.test/missing.wasm', bundledFontURLs: {} }
    })

    try {
      await expect(host.bootstrap()).rejects.toThrow('wasm 404')
      expect(pair.isTerminated()).toBe(true)
    } finally {
      host.dispose()
      runtime.dispose()
    }
  })

  test('re-sends in-flight bootstrap when a delayed module worker emits worker-ready', async () => {
    const pair = createStructuredClonePortPair()
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })

    // Start bootstrap before the runtime attaches `onmessage`, simulating a module worker whose
    // top-level `await` drained and dropped queued messages before installing its listener.
    const bootstrapPromise = host.bootstrap()
    await sleep(LOOPBACK_POLL_MS)

    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      loadCanvasKit: () => Promise.resolve(ck)
    })
    try {
      const result = await bootstrapPromise
      expect(typeof result.workerTimeOrigin).toBe('number')
    } finally {
      host.dispose()
      runtime.dispose()
    }
  })
})
