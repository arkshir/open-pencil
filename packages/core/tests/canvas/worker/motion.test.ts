import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair,
  readSurfaceRGBA
} from '#core-tests/helpers/canvas/worker-loopback'

import { colorToFill } from '@open-pencil/scene-graph/color'
import { DEFAULT_MOTION_TIMELINE } from '@open-pencil/scene-graph/motion'
import { easingPreset } from '@open-pencil/scene-graph/variables'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import {
  captureWorkerRenderState,
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  hydrateWorkerRenderState,
  type CanvasWorkerEndpoint,
  type WorkerCommand,
  type WorkerFrameAck
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createDefaultEditorState, createEditor } from '#core/editor'

const ck = await getCanvasKit()

const WIDTH = 120
const HEIGHT = 80
const POLL_MS = 5

const restores: Array<() => void> = []
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore()
})

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let tick = 0; tick <= 200; tick++) {
    if (predicate()) return
    await sleep(POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

async function renderLocalScene(
  editor: ReturnType<typeof createEditor>,
  width = WIDTH,
  height = HEIGHT
): Promise<Uint8Array> {
  const surface = expectDefined(ck.MakeSurface(width, height), 'local surface')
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
        1
      )
      if (renderer.tiledSceneCovered && !renderer.tiledScenePending) break
    }
    return readSurfaceRGBA(ck, surface, width, height)
  } finally {
    renderer.destroy()
  }
}

function createAnimatedEditor({
  duration = 1,
  loop = false,
  autoplay = true
}: {
  duration?: number
  loop?: boolean
  autoplay?: boolean
} = {}) {
  const editor = createEditor()
  restores.push(() => editor.dispose())
  editor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }
  const pageId = editor.state.currentPageId
  const frame = editor.graph.createNode('FRAME', pageId, {
    x: 0,
    y: 0,
    width: WIDTH,
    height: HEIGHT,
    fills: [colorToFill({ r: 1, g: 1, b: 1, a: 1 })],
    timeline: { ...DEFAULT_MOTION_TIMELINE, duration, loop, autoplay }
  })
  const box = editor.graph.createNode('RECTANGLE', frame.id, {
    x: 10,
    y: 20,
    width: 24,
    height: 24,
    fills: [colorToFill({ r: 0.9, g: 0.15, b: 0.15, a: 1 })],
    keyframeTracks: {
      'motion/translationX': {
        operation: 'OFFSET',
        keyframes: [
          { time: 0, value: { type: 'FLOAT', value: 0 }, easing: easingPreset('LINEAR') },
          { time: duration, value: { type: 'FLOAT', value: 60 }, easing: easingPreset('LINEAR') }
        ]
      }
    }
  })
  return { editor, frameId: frame.id, boxId: box.id }
}

function createManualFrameQueue() {
  let nextHandle = 1
  const pending = new Map<number, () => void>()
  return {
    schedule(callback: () => void): number {
      const handle = nextHandle++
      pending.set(handle, callback)
      return handle
    },
    cancel(handle: number): void {
      pending.delete(handle)
    },
    pendingCount: () => pending.size,
    flushNext(): boolean {
      const first = pending.entries().next()
      if (first.done) return false
      const [handle, callback] = first.value
      pending.delete(handle)
      callback()
      return true
    }
  }
}

function pixelAt(rgba: Uint8Array, x: number, y: number, width = WIDTH) {
  const offset = (y * width + x) * 4
  return [rgba[offset], rgba[offset + 1], rgba[offset + 2], rgba[offset + 3]]
}

describe('canvas worker motion playhead and live preview timelines', () => {
  test('forwards motionPlayhead (including held layer motion) and matches local SkiaRenderer while scrubbing', async () => {
    const { editor, frameId, boxId } = createAnimatedEditor({ duration: 1, loop: false })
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
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-motion',
      surfaceId: 'surface-motion',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false
    })
    restores.push(() => {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    })

    await host.bootstrap()
    controller.syncInitialDocument()
    await controller.attach({
      canvas: null,
      width: WIDTH,
      height: HEIGHT,
      dpr: 1,
      documentColorSpace: 'srgb',
      wideGamutDisplay: false
    })

    for (const time of [0, 0.5, 1]) {
      editor.setMotionPlayhead(frameId, time)
      controller.sendFrame(WIDTH, HEIGHT, 1)
      const seq = controller.remoteRenderer.latestSentFrameSequence
      await waitFor(
        () => controller.remoteRenderer.ackedFrameSequence >= seq,
        `scrub frame at t=${time}`
      )
      const workerPixels = readSurfaceRGBA(
        ck,
        expectDefined(surfaces.getLatestSurface(), 'worker surface'),
        WIDTH,
        HEIGHT
      )
      const localPixels = await renderLocalScene(editor)
      expect(workerPixels).toEqual(localPixels)
    }

    // Hold a layer while resizing at playhead t=0.5 so `held` motion survives structuredClone.
    editor.setMotionPlayhead(frameId, 0.5)
    expect(editor.holdLayerMotion(boxId)).toBe(true)
    editor.graph.updateNode(boxId, { width: 34 })
    editor.state.sceneVersion++
    editor.state.canvasVersion++
    editor.state.renderVersion++
    controller.sendFrame(WIDTH, HEIGHT, 1)
    const heldSeq = controller.remoteRenderer.latestSentFrameSequence
    await waitFor(
      () => controller.remoteRenderer.ackedFrameSequence >= heldSeq,
      'held motion frame'
    )
    expect(
      readSurfaceRGBA(ck, expectDefined(surfaces.getLatestSurface(), 'held surface'), WIDTH, HEIGHT)
    ).toEqual(await renderLocalScene(editor))

    // Clearing the playhead restores rest position.
    editor.clearMotionPlayhead()
    controller.sendFrame(WIDTH, HEIGHT, 1)
    const clearedSeq = controller.remoteRenderer.latestSentFrameSequence
    await waitFor(
      () => controller.remoteRenderer.ackedFrameSequence >= clearedSeq,
      'cleared playhead frame'
    )
    expect(
      readSurfaceRGBA(
        ck,
        expectDefined(surfaces.getLatestSurface(), 'cleared surface'),
        WIDTH,
        HEIGHT
      )
    ).toEqual(await renderLocalScene(editor))
  })

  test('shifts preview motion timestamps by mainTimeOrigin - workerTimeOrigin so cross-thread clocks align', () => {
    const state = createDefaultEditorState('0:1')
    state.canvasView = {
      id: 'play',
      revision: 2,
      motion: { startedAt: 1.5, pausedAt: 2.0, started: true }
    }
    const captured = captureWorkerRenderState(state, {
      viewportWidth: WIDTH,
      viewportHeight: HEIGHT,
      dpr: 1,
      showRulers: false,
      interactive: false,
      timeOriginOffsetMs: -400
    })
    const cloned = structuredClone(captured)
    expect(cloned.timeOriginOffsetMs).toBe(-400)

    // Worker started 400 ms after main thread (offset = main - worker = -400 ms = -0.4 s).
    const hydrated = hydrateWorkerRenderState(cloned)
    expect(hydrated.canvasView).toEqual({
      id: 'play',
      revision: 2,
      motion: { startedAt: 1.1, pausedAt: 1.6, started: true }
    })
  })

  test('advances live preview motion autonomously on worker rAF using timeOrigin delta and stops at end without main-thread pings', async () => {
    // Wall-clock simulation: main thread starts at 1000 ms, worker starts 300 ms later at 1300 ms.
    const mainOrigin = 1000
    const workerOrigin = 1300
    let wallClockMs = 2000

    // Main thread starts preview at wallClock = 2000 ms -> main perf.now = 1000 ms (1.0 s).
    const perfSpy = spyOn(performance, 'now').mockImplementation(() => wallClockMs - mainOrigin)
    restores.push(() => perfSpy.mockRestore())

    const { editor } = createAnimatedEditor({ duration: 1, loop: false, autoplay: true })
    const pair = createStructuredClonePortPair()
    const sentRenderCommands: WorkerCommand[] = []
    const wrappedHostEndpoint: CanvasWorkerEndpoint = {
      get onmessage() {
        return pair.hostEndpoint.onmessage
      },
      set onmessage(handler) {
        pair.hostEndpoint.onmessage = handler
      },
      get onmessageerror() {
        return pair.hostEndpoint.onmessageerror
      },
      set onmessageerror(handler) {
        pair.hostEndpoint.onmessageerror = handler
      },
      get onerror() {
        return pair.hostEndpoint.onerror
      },
      set onerror(handler) {
        pair.hostEndpoint.onerror = handler
      },
      postMessage(message: unknown, transfer?: Transferable[]) {
        const cmd = message as WorkerCommand
        if (cmd.type === 'render') sentRenderCommands.push(cmd)
        pair.hostEndpoint.postMessage(message, transfer)
      },
      start: () => pair.hostEndpoint.start?.(),
      close: () => pair.hostEndpoint.close?.(),
      terminate: () => pair.hostEndpoint.terminate?.()
    }

    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const frames = createManualFrameQueue()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(ck),
      scheduleFrame: frames.schedule,
      cancelFrame: frames.cancel,
      getTimeOrigin: () => workerOrigin
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => wrappedHostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} },
      getTimeOrigin: () => mainOrigin
    })
    const acks: WorkerFrameAck[] = []
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-live',
      surfaceId: 'surface-live',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onFrameAck: (ack) => acks.push(ack)
    })
    restores.push(() => {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    })

    await host.bootstrap()
    controller.syncInitialDocument()
    await controller.attach({
      canvas: null,
      width: WIDTH,
      height: HEIGHT,
      dpr: 1,
      documentColorSpace: 'srgb',
      wideGamutDisplay: false
    })

    // Start live preview at wallClock = 2000 ms (main startedAt = 1.0 s).
    let repaintEvents = 0
    const offRepaint = editor.onEditorEvent('repaint:requested', () => repaintEvents++)
    restores.push(offRepaint)

    editor.startPlay()
    const initialRepaints = repaintEvents
    expect(initialRepaints).toBeGreaterThanOrEqual(1)

    // Send ONLY ONE render command from the main thread.
    controller.sendFrame(WIDTH, HEIGHT, 1)
    expect(sentRenderCommands).toHaveLength(1)

    // Switch performance.now() to represent the worker thread's shifted clock (wallClock - workerOrigin).
    perfSpy.mockImplementation(() => wallClockMs - workerOrigin)

    // Wait for worker to schedule its first frame and draw at wallClock = 2000 ms (elapsed = 0.0 s).
    await waitFor(() => frames.pendingCount() === 1, 'initial worker rAF scheduled')
    frames.flushNext()
    await waitFor(() => acks.length === 1, 'ack at t=0.0s')
    const atStart = readSurfaceRGBA(
      ck,
      expectDefined(surfaces.getLatestSurface(), 'surface t=0'),
      WIDTH,
      HEIGHT
    )
    // Box starts at x=10..34, y=20..44 (red pixel at (20, 30), white at (80, 30)).
    expect(pixelAt(atStart, 20, 30)[0]).toBeGreaterThan(200)
    expect(pixelAt(atStart, 20, 30)[1]).toBeLessThan(80)
    expect(pixelAt(atStart, 80, 30)).toEqual([255, 255, 255, 255])

    // Worker autonomously scheduled the next rAF with zero additional main-thread render commands!
    expect(frames.pendingCount()).toBe(1)
    expect(sentRenderCommands).toHaveLength(1)

    // Advance wall clock by 500 ms -> elapsed = 0.5 s -> box shifted +30 px to x=40..64.
    wallClockMs = 2500
    frames.flushNext()
    await waitFor(() => acks.length === 2, 'ack at t=0.5s')
    const atMid = readSurfaceRGBA(
      ck,
      expectDefined(surfaces.getLatestSurface(), 'surface t=0.5'),
      WIDTH,
      HEIGHT
    )
    expect(pixelAt(atMid, 20, 30)).toEqual([255, 255, 255, 255])
    expect(pixelAt(atMid, 50, 30)[0]).toBeGreaterThan(200)
    expect(pixelAt(atMid, 50, 30)[1]).toBeLessThan(80)
    expect(frames.pendingCount()).toBe(1)

    // Advance wall clock past end (1.2 s elapsed) -> draws clamped final frame (x=70..94) and stops rAF!
    wallClockMs = 3200
    frames.flushNext()
    await waitFor(() => acks.length === 3, 'ack at t=1.0s end')
    const atEnd = readSurfaceRGBA(
      ck,
      expectDefined(surfaces.getLatestSurface(), 'surface t=1.0'),
      WIDTH,
      HEIGHT
    )
    expect(pixelAt(atEnd, 80, 30)[0]).toBeGreaterThan(200)
    expect(pixelAt(atEnd, 80, 30)[1]).toBeLessThan(80)
    expect(frames.pendingCount()).toBe(0)
    expect(sentRenderCommands).toHaveLength(1)

    // Main thread did NOT emit per-frame repaint pings while the remote scene renderer owned playback.
    await sleep(50)
    expect(repaintEvents).toBe(initialRepaints)
  })

  test('pauses, suspends, resumes, and stops autonomous worker rAF for looping live previews', async () => {
    let nowMs = 1000
    const perfSpy = spyOn(performance, 'now').mockImplementation(() => nowMs)
    restores.push(() => perfSpy.mockRestore())

    const { editor } = createAnimatedEditor({ duration: 1, loop: true, autoplay: true })
    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const frames = createManualFrameQueue()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(ck),
      scheduleFrame: frames.schedule,
      cancelFrame: frames.cancel
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-loop',
      surfaceId: 'surface-loop',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false
    })
    restores.push(() => {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    })

    await host.bootstrap()
    controller.syncInitialDocument()
    await controller.attach({
      canvas: null,
      width: WIDTH,
      height: HEIGHT,
      dpr: 1,
      documentColorSpace: 'srgb',
      wideGamutDisplay: false
    })

    editor.startPlay()
    controller.sendFrame(WIDTH, HEIGHT, 1)
    await waitFor(() => frames.pendingCount() === 1, 'loop frame scheduled')
    frames.flushNext()
    expect(frames.pendingCount()).toBe(1)

    // Suspending cancels worker rAF; un-suspending resumes it autonomously.
    controller.setSuspended(true)
    await waitFor(() => frames.pendingCount() === 0, 'loop rAF cancelled on suspend')
    controller.setSuspended(false)
    await waitFor(() => frames.pendingCount() === 1, 'loop rAF resumed on unsuspend')

    // Pausing preview motion draws once at pausedAt and stops scheduling further rAFs.
    nowMs = 1400
    editor.togglePlayMotion()
    controller.sendFrame(WIDTH, HEIGHT, 1)
    await sleep(POLL_MS)
    frames.flushNext()
    expect(frames.pendingCount()).toBe(0)

    // Resuming restarts autonomous rAF; stopping preview ends it cleanly.
    nowMs = 1900
    editor.togglePlayMotion()
    controller.sendFrame(WIDTH, HEIGHT, 1)
    await waitFor(() => frames.pendingCount() === 1, 'loop rAF scheduled after resume')
    frames.flushNext()
    expect(frames.pendingCount()).toBe(1)

    editor.stopPlay()
    controller.sendFrame(WIDTH, HEIGHT, 1)
    await sleep(POLL_MS)
    // Leaving `play` returns to cached tiled rendering; once initial tile settlement finishes,
    // no further autonomous rAFs are scheduled (unlike an active looping preview).
    for (let tick = 0; tick < 10 && frames.flushNext(); tick++) {
      nowMs += 16
    }
    expect(frames.pendingCount()).toBe(0)
  })
})
