import { describe, expect, test } from 'bun:test'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair
} from '#core-tests/helpers/canvas/worker-loopback'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import { TiledSceneController } from '#core/canvas/renderer/tiles'
import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  type WorkerFrameAck
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'
import { subscribeNavigationTrace } from '#core/profiler'

const ck = await getCanvasKit()

/** Brief turn wait so structuredClone microtasks deliver to the worker endpoint. */
const TURN_MS = 10

function createManualWorkerFrames() {
  let nextId = 1
  const queue = new Map<number, () => void>()
  let scheduledCount = 0
  let cancelledCount = 0
  return {
    scheduleFrame(callback: () => void): number {
      scheduledCount++
      const id = nextId++
      queue.set(id, callback)
      return id
    },
    cancelFrame(handle: number): void {
      if (queue.delete(handle)) cancelledCount++
    },
    pendingCount: () => queue.size,
    scheduledCount: () => scheduledCount,
    cancelledCount: () => cancelledCount,
    step(): boolean {
      const first = queue.entries().next().value
      if (!first) return false
      const [id, callback] = first
      queue.delete(id)
      callback()
      return true
    }
  }
}

function createLargeGridGraph(): SceneGraph {
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  for (let row = 0; row < 6; row++) {
    for (let col = 0; col < 6; col++) {
      graph.createNode('RECTANGLE', page.id, {
        x: col * 320,
        y: row * 320,
        width: 240,
        height: 240,
        fills: [colorToFill({ r: (col + 1) / 7, g: (row + 1) / 7, b: 0.45, a: 1 })]
      })
    }
  }
  return graph
}

describe('worker navigation cancellation, autonomous background settlement, and suspension', () => {
  test('TiledSceneController.cancelStaleJobs immediately drops queued jobs from earlier navigation generations', () => {
    const graph = createLargeGridGraph()
    const surface = expectDefined(ck.MakeSurface(512, 512), 'tile surface')
    const renderer = new SkiaRenderer(ck, surface)
    let clock = 0
    const tiled = new TiledSceneController({ now: () => clock })
    try {
      renderer.pageId = graph.getPages()[0].id
      renderer.viewportWidth = 512
      renderer.viewportHeight = 512
      renderer.zoom = 1
      renderer.dpr = 1
      renderer.navigationPhase = 'idle'

      // First frame renders visible tiles and queues overscan ring for generation 1.
      const first = tiled.renderFrame(renderer, surface.getCanvas(), graph, 1, 1)
      expect(first.covered).toBe(true)
      expect(first.backgroundPending).toBe(true)

      // Immediately cancel before the next frame executes (direction reversal -> generation 2).
      const cancelled = tiled.cancelStaleJobs(2, 1)
      expect(cancelled).toBeGreaterThan(0)
      expect(tiled.cancelStaleJobs(2, 1)).toBe(0)

      // Next frame reports the cancelled jobs in its scheduler metrics.
      clock += 10
      renderer.panX = -120
      renderer.navigationPhase = 'pan'
      const reversed = tiled.renderFrame(renderer, surface.getCanvas(), graph, 1, 2)
      expect(reversed.metrics.cancelledJobs).toBeGreaterThanOrEqual(cancelled)
    } finally {
      tiled.destroy()
      renderer.destroy()
    }
  })

  test('coalesces queued worker render commands and cancels earlier navigation generation tile jobs on reversal', async () => {
    const editor = createEditor({ graph: createLargeGridGraph() })
    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const frames = createManualWorkerFrames()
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
    const acks: WorkerFrameAck[] = []
    const cancelledPerTrace: number[] = []
    const stopTrace = subscribeNavigationTrace((entry) => {
      if (entry.name === 'render:end' && entry.detail?.layer === 'tiled-scheduler') {
        cancelledPerTrace.push(Number(entry.detail.cancelledJobs ?? 0))
      }
    })
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-nav',
      surfaceId: 'surface-nav',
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

      // Frame 1 at generation 1 renders visible tiles and queues overscan jobs for generation 1.
      editor.state.navigation = { phase: 'idle', generation: 1, lastInputAt: 10 }
      controller.sendFrame(512, 512, 1)
      await sleep(TURN_MS)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)
      expect(acks).toHaveLength(1)

      // Burst multiple reversed pan/zoom renders before the worker's next rAF fires.
      editor.state.panX = -200
      editor.state.navigation = { phase: 'pan', generation: 2, lastInputAt: 20 }
      controller.sendFrame(512, 512, 1)

      editor.state.panX = 160
      editor.state.panY = -80
      editor.state.zoom = 1.25
      editor.state.navigation = { phase: 'zoom', generation: 3, lastInputAt: 30 }
      controller.sendFrame(512, 512, 1)
      await sleep(TURN_MS)

      // Only one worker rAF should be pending, and stepping it draws only the latest generation 3.
      expect(frames.pendingCount()).toBe(1)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)

      expect(acks).toHaveLength(2)
      expect(acks[1].navigationGeneration).toBe(3)
      expect(acks[1].drawnView).toEqual({ panX: 160, panY: -80, zoom: 1.25 })
      expect(cancelledPerTrace.at(-1)).toBeGreaterThan(0)
    } finally {
      stopTrace()
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })

  test('runs autonomous background settlement stages without waking the main thread until idle, and pauses when suspended', async () => {
    const editor = createEditor({ graph: createLargeGridGraph() })
    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const frames = createManualWorkerFrames()

    const originalNow = performance.now.bind(performance)
    let fakeNow = 1000
    performance.now = () => fakeNow

    let rawWorkerMessages = 0
    const trackedHostEndpoint = pair.hostEndpoint
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(ck),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => {
        const originalPost = pair.workerEndpoint.postMessage.bind(pair.workerEndpoint)
        pair.workerEndpoint.postMessage = (message, transfer) => {
          if (
            typeof message === 'object' &&
            message !== null &&
            'type' in message &&
            message.type === 'frame-ack'
          ) {
            rawWorkerMessages++
          }
          originalPost(message, transfer)
        }
        return trackedHostEndpoint
      },
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const acks: WorkerFrameAck[] = []
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-bg',
      surfaceId: 'surface-bg',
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

      controller.sendFrame(512, 512, 1)
      await sleep(TURN_MS)

      // Frame 1 covers visible tiles and leaves background stages pending (overscan, page copy, pyramid, backdrop).
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)
      expect(rawWorkerMessages).toBe(1)
      expect(acks[0].tiledSceneCovered).toBe(true)
      expect(acks[0].tiledScenePending).toBe(false)
      expect(acks[0].tiledSceneBackgroundPending).toBe(true)
      expect(frames.pendingCount()).toBe(1)

      // Step 2 intermediate autonomous background frames — zero frame-ack messages wake main thread!
      fakeNow += 20
      expect(frames.step()).toBe(true)
      expect(frames.pendingCount()).toBe(1)
      fakeNow += 20
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)
      expect(rawWorkerMessages).toBe(1)
      expect(frames.pendingCount()).toBe(1)

      // Suspend pauses autonomous worker submission and cancels the queued rAF immediately.
      controller.setSuspended(true)
      await sleep(TURN_MS)
      expect(frames.pendingCount()).toBe(0)
      expect(frames.cancelledCount()).toBeGreaterThanOrEqual(1)

      // A render sent while suspended is stored without scheduling a frame.
      editor.state.panX = -480
      editor.state.zoom = 1.5
      controller.sendFrame(512, 512, 1, true)
      await sleep(TURN_MS)
      expect(frames.pendingCount()).toBe(0)

      // Resume draws the stored frame and then finishes all background stages silently until idle.
      controller.setSuspended(false)
      await sleep(TURN_MS)
      expect(frames.pendingCount()).toBe(1)
      expect(frames.step()).toBe(true)
      await sleep(TURN_MS)
      expect(acks.at(-1)?.drawnView.panX).toBe(-480)
      const acksAfterResume = rawWorkerMessages

      let autonomousSteps = 0
      while (frames.pendingCount() > 0 && autonomousSteps < 64) {
        fakeNow += 20
        frames.step()
        autonomousSteps++
      }
      await sleep(TURN_MS)

      expect(autonomousSteps).toBeGreaterThan(1)
      expect(frames.pendingCount()).toBe(0)
      // At most ONE final idle ack was emitted despite multiple autonomous background frames.
      expect(rawWorkerMessages).toBe(acksAfterResume + 1)
      expect(controller.remoteRenderer.tiledSceneBackgroundPending).toBe(false)
    } finally {
      performance.now = originalNow
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })
})
