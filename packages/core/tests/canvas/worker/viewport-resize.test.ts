import { describe, expect, test } from 'bun:test'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair,
  readSurfaceRGBA
} from '#core-tests/helpers/canvas/worker-loopback'

import { type ColorProfile, SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  type WorkerFrameAck,
  type WorkerSurfaceAllocator
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'

const ck = await getCanvasKit()

/** Polling slice while awaiting asynchronous loopback ticks in headless tests. */
const POLL_MS = 5

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let tick = 0; tick <= 200; tick++) {
    if (predicate()) return
    await sleep(POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

async function renderLocalScene(
  editor: ReturnType<typeof createEditor>,
  width: number,
  height: number,
  dpr: number
): Promise<Uint8Array> {
  const pixelWidth = Math.max(1, Math.round(width * dpr))
  const pixelHeight = Math.max(1, Math.round(height * dpr))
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

function makeTestGraph(colorSpace: ColorProfile = 'srgb'): SceneGraph {
  const graph = new SceneGraph()
  graph.documentColorSpace = colorSpace
  const page = graph.getPages()[0]
  graph.createNode('RECTANGLE', page.id, {
    x: 10,
    y: 12,
    width: 48,
    height: 36,
    fills: [colorToFill({ r: 0.85, g: 0.2, b: 0.3, a: 1 })]
  })
  graph.createNode('ELLIPSE', page.id, {
    x: 70,
    y: 22,
    width: 34,
    height: 34,
    fills: [colorToFill({ r: 0.12, g: 0.58, b: 0.9, a: 1 })]
  })
  return graph
}

describe('worker viewport resize, DPR scaling, reuse fallback, and P3 reporting', () => {
  test('sizes bitmaps to rounded width*dpr x height*dpr, preserves cached tiles on same-context resize, and re-renders at native DPR', async () => {
    const editor = createEditor({ graph: makeTestGraph() })
    editor.state.pageColor = { r: 0.95, g: 0.96, b: 0.98, a: 1 }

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
    const acks: WorkerFrameAck[] = []
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-dpr',
      surfaceId: 'surface-dpr',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onFrameAck: (ack) => acks.push(ack)
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      // Fractional DPR: 133 * 1.5 = 199.5 -> 200, 81 * 1.5 = 121.5 -> 122.
      await controller.attach({
        canvas: null,
        width: 133,
        height: 81,
        dpr: 1.5,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
      expect(surfaces.getSize()).toEqual({ width: 200, height: 122 })

      controller.sendFrame(133, 81, 1.5)
      await waitFor(
        () =>
          controller.remoteRenderer.tiledSceneCovered &&
          !controller.remoteRenderer.tiledScenePending,
        'initial 1.5x settlement'
      )

      const initialPixels = readSurfaceRGBA(
        ck,
        expectDefined(surfaces.getLatestSurface(), '1.5x surface'),
        200,
        122
      )
      expect(initialPixels).toEqual(await renderLocalScene(editor, 133, 81, 1.5))
      const progressBeforeResize = controller.remoteRenderer.tiledScene.visibleTileProgress

      // Grow within the same 512px tile at dpr=1.5: context is reused and cached tile survives.
      controller.resize({ width: 160, height: 100, dpr: 1.5 })
      controller.sendFrame(160, 100, 1.5)
      const resizeSeq = controller.remoteRenderer.latestSentFrameSequence
      await waitFor(
        () =>
          controller.remoteRenderer.ackedFrameSequence >= resizeSeq &&
          controller.remoteRenderer.tiledSceneCovered &&
          !controller.remoteRenderer.tiledScenePending,
        'same-context resize settlement'
      )
      expect(surfaces.getSize()).toEqual({ width: 240, height: 150 })
      expect(surfaces.getCounts()).toEqual({ createCalls: 1, resizeCalls: 1, contextReleases: 0 })
      expect(controller.remoteRenderer.tiledScene.visibleTileProgress).toBe(progressBeforeResize)

      // Standalone DPR change (1.5 -> 2) without a separate sendFrame still updates bitmap & draws at 2x.
      const acksBeforeDpr = acks.length
      controller.resize({ width: 160, height: 100, dpr: 2 })
      await waitFor(
        () =>
          acks.length > acksBeforeDpr &&
          surfaces.getSize().width === 320 &&
          surfaces.getSize().height === 200 &&
          controller.remoteRenderer.tiledSceneCovered &&
          !controller.remoteRenderer.tiledScenePending,
        '2x DPR re-render settlement'
      )
      expect(controller.remoteRenderer.tiledScene.visibleTileProgress).toBeGreaterThan(
        progressBeforeResize
      )
      const hiDpiPixels = readSurfaceRGBA(
        ck,
        expectDefined(surfaces.getLatestSurface(), '2x surface'),
        320,
        200
      )
      expect(hiDpiPixels).toEqual(await renderLocalScene(editor, 160, 100, 2))
    } finally {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })

  test('falls back to full surface recreation when context reuse fails or throws, and reports null presentation when both fail', async () => {
    const editor = createEditor({ graph: makeTestGraph() })
    const pair = createStructuredClonePortPair()
    const base = createHeadlessWorkerSurfaceAllocator()
    let resizeMode: 'ok' | 'null' | 'throw' = 'null'
    let failCreate = false

    const flakyAllocator: WorkerSurfaceAllocator = {
      create(canvasKit, request) {
        if (failCreate) return null
        return base.allocator.create(canvasKit, request)
      },
      resize(canvasKit, current, request) {
        if (resizeMode === 'null') return null
        if (resizeMode === 'throw') throw new Error('GL resize failure')
        return base.allocator.resize?.(canvasKit, current, request) ?? null
      }
    }

    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: flakyAllocator,
      loadCanvasKit: () => Promise.resolve(ck)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const presentations: Array<ColorProfile | null> = []
    const errors: string[] = []
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-fallback',
      surfaceId: 'surface-fallback',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onPresentation: (profile) => presentations.push(profile),
      onError: (error) => errors.push(error.message)
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      await controller.attach({
        canvas: null,
        width: 100,
        height: 80,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
      controller.sendFrame(100, 80, 1)
      await waitFor(() => controller.remoteRenderer.tiledSceneCovered, 'initial frame')

      // 1. resize() returns null -> falls back to create() and releases old context.
      controller.resize({ width: 140, height: 90, dpr: 1 })
      controller.sendFrame(140, 90, 1)
      const seq1 = controller.remoteRenderer.latestSentFrameSequence
      await waitFor(
        () =>
          controller.remoteRenderer.ackedFrameSequence >= seq1 &&
          controller.remoteRenderer.tiledSceneCovered,
        'null-resize fallback settlement'
      )
      expect(base.getSize()).toEqual({ width: 140, height: 90 })
      expect(base.getCounts()).toEqual({ createCalls: 2, resizeCalls: 0, contextReleases: 1 })
      expect(errors).toEqual([])

      // 2. resize() throws -> falls back to create() cleanly as well.
      resizeMode = 'throw'
      controller.resize({ width: 120, height: 70, dpr: 2 })
      controller.sendFrame(120, 70, 2)
      const seq2 = controller.remoteRenderer.latestSentFrameSequence
      await waitFor(
        () =>
          controller.remoteRenderer.ackedFrameSequence >= seq2 &&
          controller.remoteRenderer.tiledSceneCovered,
        'throw-resize fallback settlement'
      )
      expect(base.getSize()).toEqual({ width: 240, height: 140 })
      expect(base.getCounts()).toEqual({ createCalls: 3, resizeCalls: 0, contextReleases: 2 })
      expect(errors).toEqual([])
      expect(
        readSurfaceRGBA(ck, expectDefined(base.getLatestSurface(), 'recreated 2x'), 240, 140)
      ).toEqual(await renderLocalScene(editor, 120, 70, 2))

      // 3. Both resize() and create() fail -> reports presentation null + surface error.
      resizeMode = 'null'
      failCreate = true
      controller.resize({ width: 150, height: 100, dpr: 1 })
      await waitFor(() => presentations.includes(null) && errors.length > 0, 'failed resize error')
      expect(presentations.at(-1)).toBeNull()
    } finally {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })

  test('reports Display P3 vs sRGB presentation across attach, graph:replaced, resize, and restore', async () => {
    const editor = createEditor({ graph: makeTestGraph('srgb') })
    const pair = createStructuredClonePortPair()
    const base = createHeadlessWorkerSurfaceAllocator()
    let supportsP3Buffer = true

    const p3Allocator: WorkerSurfaceAllocator = {
      create(canvasKit, request) {
        const allocated = base.allocator.create(canvasKit, request)
        if (!allocated) return null
        const presentation: ColorProfile =
          request.documentColorSpace === 'display-p3' &&
          request.wideGamutDisplay &&
          supportsP3Buffer
            ? 'display-p3'
            : 'srgb'
        return { ...allocated, presentation }
      },
      resize(canvasKit, current, request) {
        const allocated = base.allocator.resize?.(canvasKit, current, request) ?? null
        if (!allocated) return null
        const presentation: ColorProfile =
          request.documentColorSpace === 'display-p3' &&
          request.wideGamutDisplay &&
          supportsP3Buffer
            ? 'display-p3'
            : 'srgb'
        return { ...allocated, presentation }
      }
    }

    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: p3Allocator,
      loadCanvasKit: () => Promise.resolve(ck)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const presentations: Array<ColorProfile | null> = []
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-p3',
      surfaceId: 'surface-p3',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onPresentation: (profile) => presentations.push(profile)
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      const attached = await controller.attach({
        canvas: null,
        width: 120,
        height: 90,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: true
      })
      expect(attached.presentation).toBe('srgb')

      // graph:replaced with a Display P3 document reconfigures worker presentation automatically.
      editor.replaceGraph(makeTestGraph('display-p3'))
      await waitFor(() => presentations.at(-1) === 'display-p3', 'P3 after graph:replaced')
      expect(presentations).toEqual(['display-p3'])

      // Moving to an sRGB display downgrades presentation to sRGB while keeping P3 document.
      controller.resize({
        width: 120,
        height: 90,
        dpr: 1,
        documentColorSpace: 'display-p3',
        wideGamutDisplay: false
      })
      await waitFor(() => presentations.length === 2, 'sRGB on non-wide-gamut display')
      expect(presentations).toEqual(['display-p3', 'srgb'])

      // Requesting P3 again when float storage is rejected emits the resolved 'srgb' fallback.
      supportsP3Buffer = false
      controller.resize({
        width: 120,
        height: 90,
        dpr: 1,
        documentColorSpace: 'display-p3',
        wideGamutDisplay: true
      })
      await waitFor(() => presentations.length === 3, 'resolved sRGB fallback emitted')
      expect(presentations).toEqual(['display-p3', 'srgb', 'srgb'])

      // Restore with float storage available again reports Display P3.
      supportsP3Buffer = true
      controller.release()
      const restored = await controller.restore({
        width: 120,
        height: 90,
        dpr: 2,
        documentColorSpace: 'display-p3',
        wideGamutDisplay: true
      })
      expect(restored.presentation).toBe('display-p3')
      expect(base.getSize()).toEqual({ width: 240, height: 180 })
    } finally {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })
})
