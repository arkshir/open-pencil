import { describe, expect, test } from 'bun:test'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair,
  readSurfaceRGBA
} from '#core-tests/helpers/canvas/worker-loopback'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import {
  alignWorkerTimestamp,
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  parseWorkerEvent,
  type WorkerFrameAck
} from '#core/canvas/worker'
import { captureWorkerFrameTelemetry } from '#core/canvas/worker/telemetry'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'
import {
  emitNavigationTrace,
  subscribeNavigationTrace,
  type NavigationTraceEvent
} from '#core/profiler'

const ck = await getCanvasKit()

/** Brief turn wait so structuredClone microtasks deliver across loopback endpoints. */
const TURN_MS = 10

function createGridGraph(): SceneGraph {
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      graph.createNode('RECTANGLE', page.id, {
        x: col * 300,
        y: row * 300,
        width: 220,
        height: 220,
        fills: [colorToFill({ r: (col + 1) / 5, g: (row + 1) / 5, b: 0.4, a: 1 })]
      })
    }
  }
  return graph
}

function createManualFrames() {
  let nextId = 1
  const queue = new Map<number, () => void>()
  return {
    scheduleFrame(callback: () => void): number {
      const id = nextId++
      queue.set(id, callback)
      return id
    },
    cancelFrame(handle: number): void {
      queue.delete(handle)
    },
    step(): boolean {
      const first = queue.entries().next().value
      if (!first) return false
      queue.delete(first[0])
      first[1]()
      return true
    }
  }
}

describe('worker frame telemetry and profiler HUD sync', () => {
  test('aligns worker timestamps using performance.timeOrigin delta and validates telemetry schemas', () => {
    // offset = mainTimeOrigin - workerTimeOrigin = 1000 - 5250 = -4250
    // worker t=200 maps to main t = 200 + (5250 - 1000) = 4450
    expect(alignWorkerTimestamp(200, 1000 - 5250)).toBe(4450)
    expect(alignWorkerTimestamp(200, 0)).toBe(200)
    expect(alignWorkerTimestamp(200, undefined)).toBe(200)

    const valid = parseWorkerEvent({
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
      visibleTileProgress: 2,
      hasPendingWork: false,
      telemetry: {
        phases: { sceneMs: 3.2, flushMs: 0.8 },
        tiles: {
          jobsSubmitted: 2,
          mandatoryCompleted: 2,
          interruptibleCompleted: 0,
          overBudgetJobs: 1,
          deadlineOverruns: 1,
          deadlineOverrunMs: 1.4,
          cancelledJobs: 3,
          deferredJobs: 0,
          remaining: 0,
          maximumJobRenderMs: 4.5,
          tileCacheEntries: 2,
          tileCacheBytes: 2048,
          visibleTileCount: 2,
          presentedTileCount: 2,
          fallbackTileCount: 0
        },
        totalNodes: 16,
        culledNodes: 4,
        drawCalls: 12,
        gpuTimeMs: 0.6,
        scenePictureCacheHit: true,
        scenePictureMode: 'hit',
        scenePictureMissReason: 'tiled',
        traces: [
          {
            name: 'render:end',
            timestamp: 123.5,
            detail: { layer: 'scene', flushMs: 0.8 }
          }
        ]
      }
    })
    expect(valid?.type).toBe('frame-ack')

    expect(
      parseWorkerEvent({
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
        visibleTileProgress: 0,
        hasPendingWork: false,
        telemetry: {
          phases: { sceneMs: -1, flushMs: 0 },
          tiles: {}
        }
      })
    ).toBeNull()
  })

  test('relays phase durations, tile counters, cancellations, and timeOrigin-aligned openpencil:* marks once per frame', async () => {
    const mainTimeOrigin = 1_000
    const workerTimeOrigin = 5_250
    const expectedShift = workerTimeOrigin - mainTimeOrigin

    const editor = createEditor({ graph: createGridGraph() })
    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const frames = createManualFrames()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(ck),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      getTimeOrigin: () => workerTimeOrigin
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} },
      getTimeOrigin: () => mainTimeOrigin
    })

    const acks: WorkerFrameAck[] = []
    const receivedTraces: NavigationTraceEvent[] = []
    const recordedMarks: Array<{ name: string; startTime: number | undefined }> = []
    const originalMark = performance.mark.bind(performance)
    performance.mark = ((name: string, options?: PerformanceMarkOptions) => {
      if (name.startsWith('openpencil:')) {
        recordedMarks.push({ name, startTime: options?.startTime })
      }
      return originalMark(name, options)
    }) as typeof performance.mark

    const stopTrace = subscribeNavigationTrace((event) => {
      receivedTraces.push(event)
    })
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-telemetry',
      surfaceId: 'surface-telemetry',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onFrameAck: (ack) => acks.push(ack)
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      await controller.attach({
        canvas: null,
        width: 512,
        height: 512,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })

      editor.state.navigation = { phase: 'idle', generation: 1, lastInputAt: 10 }
      controller.sendFrame(512, 512, 1)
      await sleep(TURN_MS)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)

      expect(acks).toHaveLength(1)
      const telemetry = expectDefined(acks[0].telemetry, 'first frame-ack telemetry')
      expect(telemetry.phases.sceneMs).toBeGreaterThanOrEqual(0)
      expect(telemetry.phases.flushMs).toBeGreaterThanOrEqual(0)
      expect(telemetry.tiles.jobsSubmitted).toBeGreaterThan(0)
      expect(telemetry.tiles.jobsSubmitted).toBe(
        telemetry.tiles.mandatoryCompleted + telemetry.tiles.interruptibleCompleted
      )
      expect(telemetry.tiles.overBudgetJobs).toBeGreaterThanOrEqual(0)
      expect(telemetry.tiles.deadlineOverruns).toBeGreaterThanOrEqual(0)
      expect(telemetry.tiles.tileCacheEntries).toBeGreaterThan(0)
      expect(telemetry.tiles.tileCacheBytes).toBeGreaterThan(0)

      // Worker emitted render:start, render:end (tiled-scheduler), tiles:coverage-complete, render:end (scene).
      const workerTraces = telemetry.traces
      expect(workerTraces.some((event) => event.name === 'render:start')).toBe(true)
      expect(
        workerTraces.some(
          (event) => event.name === 'render:end' && event.detail.layer === 'tiled-scheduler'
        )
      ).toBe(true)
      expect(workerTraces.some((event) => event.name === 'tiles:coverage-complete')).toBe(true)
      expect(
        workerTraces.some((event) => event.name === 'render:end' && event.detail.layer === 'scene')
      ).toBe(true)

      // Replayed exactly once on the main thread with timestamps shifted by workerTimeOrigin - mainTimeOrigin.
      expect(receivedTraces).toHaveLength(workerTraces.length)
      for (const [index, raw] of workerTraces.entries()) {
        const replayed = receivedTraces[index]
        expect(replayed.name).toBe(raw.name)
        expect(replayed.timestamp).toBeCloseTo(raw.timestamp + expectedShift, 6)
        expect(replayed.detail.renderThread).toBe('worker')
        expect(recordedMarks[index].name).toBe(`openpencil:${raw.name}`)
        expect(recordedMarks[index].startTime).toBeCloseTo(raw.timestamp + expectedShift, 6)
      }

      // Direction reversal cancels queued overscan jobs and reports cancelledJobs in ack + trace.
      editor.state.panX = -180
      editor.state.navigation = { phase: 'pan', generation: 2, lastInputAt: 20 }
      controller.sendFrame(512, 512, 1)
      await sleep(TURN_MS)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)

      const secondTelemetry = expectDefined(acks[1].telemetry, 'second frame-ack telemetry')
      expect(secondTelemetry.tiles.cancelledJobs).toBeGreaterThan(0)
      const schedulerTrace = receivedTraces.findLast(
        (event) => event.name === 'render:end' && event.detail.layer === 'tiled-scheduler'
      )
      expect(schedulerTrace?.detail.cancelledJobs).toBe(secondTelemetry.tiles.cancelledJobs)
    } finally {
      stopTrace()
      performance.mark = originalMark
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })

  test('syncs profiler HUD visibility and worker scene metrics to the local overlay renderer and clears on release', async () => {
    const editor = createEditor({ graph: createGridGraph() })
    const overlaySurface = expectDefined(ck.MakeSurface(400, 260), 'overlay surface')
    const overlayRenderer = new SkiaRenderer(ck, overlaySurface)
    overlayRenderer.tracksSceneSettlement = false
    editor.setCanvasKit(ck, overlayRenderer)

    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const frames = createManualFrames()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(ck),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })

    const marks: string[] = []
    const originalMark = performance.mark.bind(performance)
    performance.mark = ((name: string, options?: PerformanceMarkOptions) => {
      if (name.startsWith('openpencil:')) marks.push(name)
      return originalMark(name, options)
    }) as typeof performance.mark

    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-hud',
      surfaceId: 'surface-hud',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      await controller.attach({
        canvas: null,
        width: 400,
        height: 260,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })

      // Render once before enabling HUD -> overlay keeps no marks (no subscribers, HUD hidden).
      controller.sendFrame(400, 260, 1)
      await sleep(TURN_MS)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)
      expect(marks).toHaveLength(0)

      // Toggle profiler on across both renderers, matching store.toggleProfiler().
      for (const renderer of editor.canvasRenderers) renderer.profiler.setVisible(true)
      expect(controller.remoteRenderer.profiler.hudVisible).toBe(true)
      await sleep(TURN_MS)
      // Worker scheduled a redraw after set-profiler-visible(true).
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)

      // Aligned User Timing marks emitted while profiler HUD is visible even without a subscriber.
      expect(marks).toContain('openpencil:render:end')

      const remoteMetrics = expectDefined(
        controller.remoteRenderer.profiler.latestMetrics,
        'remote latestMetrics'
      )
      expect(overlayRenderer.profiler.stats.remoteScene).toEqual(remoteMetrics)
      expect(remoteMetrics.sceneMs).toBeGreaterThanOrEqual(0)
      expect(remoteMetrics.flushMs).toBeGreaterThanOrEqual(0)

      // Overlay's own cpuTime stays owned by overlay frames, and drawHUD paints visibly.
      overlaySurface.getCanvas().clear(ck.Color4f(0, 0, 0, 0))
      const beforeHud = readSurfaceRGBA(ck, overlaySurface, 400, 260)
      overlayRenderer.profiler.stats.recordFrame(0.42)
      overlayRenderer.profiler.drawHUD(overlaySurface.getCanvas(), false)
      overlaySurface.flush()
      const afterHud = readSurfaceRGBA(ck, overlaySurface, 400, 260)
      expect(overlayRenderer.profiler.stats.cpuTime).toBe(0.42)
      expect(afterHud.some((byte, index) => byte !== beforeHud[index])).toBe(true)

      // Release clears remote scene metrics on the local overlay renderer so fallback isn't stale.
      controller.release()
      expect(overlayRenderer.profiler.stats.remoteScene).toBeNull()
      expect(controller.remoteRenderer.profiler.latestMetrics).toBeNull()
      expect(controller.remoteRenderer.profiler.hudVisible).toBe(true)

      // Restore keeps profiler HUD visibility synced back to the remounted worker surface.
      await controller.restore({
        width: 400,
        height: 260,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
      marks.length = 0
      controller.sendFrame(400, 260, 1)
      await sleep(TURN_MS)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)
      expect(marks).toContain('openpencil:render:end')
      expect(overlayRenderer.profiler.stats.remoteScene).not.toBeNull()
    } finally {
      performance.mark = originalMark
      controller.dispose()
      host.dispose()
      runtime.dispose()
      editor.removeCanvasRenderer(overlayRenderer)
      overlayRenderer.destroy()
    }
  })

  test('keeps remote renderer pending across settling-to-idle until the idle frame acknowledges tiles:coverage-complete', async () => {
    const editor = createEditor({ graph: createGridGraph() })
    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const frames = createManualFrames()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(ck),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const coverageEvents: NavigationTraceEvent[] = []
    const stopTrace = subscribeNavigationTrace((event) => {
      if (event.name === 'tiles:coverage-complete') coverageEvents.push(event)
    })
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-settle',
      surfaceId: 'surface-settle',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      await controller.attach({
        canvas: null,
        width: 512,
        height: 512,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })

      // Render while settling: visible tiles are already covered, so coverage-complete waits for idle.
      editor.setNavigationPhase('zoom', 10)
      editor.setNavigationPhase('settling', 10)
      controller.sendFrame(512, 512, 1)
      await sleep(TURN_MS)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)
      expect(controller.remoteRenderer.tiledSceneCovered).toBe(true)
      expect(coverageEvents).toHaveLength(0)

      // Transitioning to idle must synchronously hold settlement pending until the idle frame acks.
      editor.setNavigationPhase('idle', 20)
      expect(controller.remoteRenderer.tiledScenePending).toBe(true)
      expect(controller.remoteRenderer.tiledSceneCovered).toBe(false)

      controller.sendFrame(512, 512, 1)
      await sleep(TURN_MS)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)
      expect(controller.remoteRenderer.tiledScenePending).toBe(false)
      expect(controller.remoteRenderer.tiledSceneCovered).toBe(true)
      expect(coverageEvents).toHaveLength(1)
    } finally {
      stopTrace()
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })

  test('counts deferred tile jobs in jobsSubmitted alongside mandatory and interruptible completions', () => {
    const surface = ck.MakeSurface(32, 32)
    expect(surface).not.toBeNull()
    const renderer = new SkiaRenderer(ck, expectDefined(surface, 'surface'), null)
    try {
      const telemetry = captureWorkerFrameTelemetry(renderer, () => {
        emitNavigationTrace('render:end', {
          layer: 'tiled-scheduler',
          mandatoryCompleted: 2,
          interruptibleCompleted: 3,
          deferredJobs: 1,
          remaining: 4,
          overBudgetJobs: 1,
          deadlineOverrunMs: 2.5,
          cancelledJobs: 0,
          maximumJobRenderMs: 9.2,
          tileCacheEntries: 5,
          tileCacheBytes: 1024,
          visibleTileCount: 6,
          presentedTileCount: 5,
          fallbackTileCount: 1
        })
      })
      expect(telemetry.tiles.jobsSubmitted).toBe(6)
      expect(telemetry.tiles.deferredJobs).toBe(1)
    } finally {
      renderer.destroy()
    }
  })

  test('scopes remote scene profiler HUD metrics to each split pane overlay renderer', async () => {
    const editor = createEditor({ graph: createGridGraph() })
    const surfaceA = expectDefined(ck.MakeSurface(64, 64), 'overlay A')
    const surfaceB = expectDefined(ck.MakeSurface(64, 64), 'overlay B')
    const overlayA = new SkiaRenderer(ck, surfaceA, null)
    const overlayB = new SkiaRenderer(ck, surfaceB, null)
    editor.setCanvasKit(ck, overlayA)
    editor.setCanvasKit(ck, overlayB)

    const pair = createStructuredClonePortPair()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: createHeadlessWorkerSurfaceAllocator().allocator,
      loadCanvasKit: () => Promise.resolve(ck)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const controllerA = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-split-hud',
      surfaceId: 'pane-a',
      getOverlayRenderer: () => overlayA,
      shouldShowRulers: () => false,
      ensureLocalRenderer: false
    })
    const controllerB = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-split-hud',
      surfaceId: 'pane-b',
      ownsDocument: false,
      getOverlayRenderer: () => overlayB,
      shouldShowRulers: () => false,
      ensureLocalRenderer: false
    })

    try {
      await host.bootstrap()
      await controllerA.attach({
        canvas: null,
        width: 256,
        height: 256,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
      await controllerB.attach({
        canvas: null,
        width: 512,
        height: 512,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })

      controllerA.sendFrame(256, 256, 1)
      await sleep(50)
      expect(overlayA.profiler.stats.remoteScene).not.toBeNull()
      // Pane A ack must NOT overwrite Pane B's overlay HUD.
      expect(overlayB.profiler.stats.remoteScene).toBeNull()

      controllerB.sendFrame(512, 512, 1)
      await sleep(50)
      const metricsB = overlayB.profiler.stats.remoteScene
      expect(metricsB).not.toBeNull()

      // Releasing Pane A clears only Pane A's overlay HUD, leaving Pane B untouched.
      controllerA.release()
      expect(overlayA.profiler.stats.remoteScene).toBeNull()
      expect(overlayB.profiler.stats.remoteScene).toEqual(metricsB)
    } finally {
      controllerA.dispose()
      controllerB.dispose()
      host.dispose()
      runtime.dispose()
      editor.removeCanvasRenderer(overlayA)
      editor.removeCanvasRenderer(overlayB)
      overlayA.destroy()
      overlayB.destroy()
    }
  })
})
