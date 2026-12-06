import { describe, expect, test } from 'bun:test'

import { readSurfaceRGBA } from '#core-tests/helpers/canvas/worker-loopback'
import { noop } from 'es-toolkit'

import type { CanvasKit, GrDirectContext, Surface } from '@open-pencil/canvaskit'
import type { ColorProfile } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'
import { asDouble } from '@open-pencil/test-support/doubles'

import {
  attachCanvasContextListeners,
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWebGL2WorkerSurfaceAllocator,
  createWebGLContextParking,
  createWorkerSceneController,
  type CanvasWorkerEndpoint,
  type WorkerFrameAck,
  type WorkerSurfaceAllocator
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'
import { fontManager } from '#core/text/font/manager'

const realCk = await getCanvasKit()

/** Polling slice while awaiting asynchronous loopback frames. */
const POLL_MS = 5
/** Brief wait confirming lost or detached surfaces emit no frames. */
const QUIET_MS = 25

class EventfulOffscreenCanvas extends EventTarget {
  width = 1
  height = 1
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let tick = 0; tick <= 200; tick++) {
    if (predicate()) return
    await sleep(POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function createCanvasTransferPortPair() {
  let closed = false
  let terminated = false
  const isStopped = () => closed || terminated

  function clonePreservingCanvas(message: unknown): unknown {
    if (
      typeof message === 'object' &&
      message !== null &&
      'canvas' in message &&
      message.canvas instanceof EventfulOffscreenCanvas
    ) {
      const { canvas, ...rest } = message as { canvas: EventfulOffscreenCanvas }
      return { ...structuredClone(rest), canvas }
    }
    return structuredClone(message)
  }

  function deliver(target: CanvasWorkerEndpoint, data: unknown) {
    if (isStopped()) return
    queueMicrotask(() => {
      if (isStopped()) return
      target.onmessage?.(new MessageEvent<unknown>('message', { data }))
    })
  }

  function makeEndpoint(onSend: (data: unknown) => void): CanvasWorkerEndpoint {
    return {
      onmessage: null,
      onmessageerror: null,
      onerror: null,
      postMessage(message: unknown) {
        if (isStopped()) return
        onSend(clonePreservingCanvas(message))
      },
      close() {
        closed = true
      },
      terminate() {
        terminated = true
      }
    }
  }

  const hostEndpoint = makeEndpoint((data) => deliver(workerEndpoint, data))
  const workerEndpoint = makeEndpoint((data) => deliver(hostEndpoint, data))
  return { hostEndpoint, workerEndpoint }
}

interface FakeGLCanvas {
  width: number
  height: number
  readonly gl: WebGL2RenderingContext
  getContext(kind: string): WebGL2RenderingContext | null
}

function makeFakeGLCanvas(): FakeGLCanvas {
  const gl = asDouble<WebGL2RenderingContext>({
    isContextLost: () => false
  })
  return {
    width: 0,
    height: 0,
    gl,
    getContext(kind: string) {
      return kind === 'webgl2' ? gl : null
    }
  }
}

function createMockCanvasKit(options?: {
  failParkingGrModes?: Array<'ok' | 'throw' | 'null'>
  failOnScreenSurface?: boolean
}) {
  let nextHandle = 1
  const handlesToCanvas = new Map<number, FakeGLCanvas>()
  const deletedHandles: number[] = []
  const deletedGrHandles: number[] = []
  const parkingModes = [...(options?.failParkingGrModes ?? [])]
  const parkingHandleIds = new Set<number>()
  let currentCtx: WebGL2RenderingContext | null = null

  const ckObj = {
    get ctx() {
      return currentCtx
    },
    set ctx(value: WebGL2RenderingContext | null) {
      currentCtx = value
    },
    ColorSpace: { SRGB: 'srgb' },
    GetWebGLContext(canvas: FakeGLCanvas) {
      const handle = nextHandle++
      handlesToCanvas.set(handle, canvas)
      currentCtx = canvas.gl
      return handle
    },
    MakeGrContext(handle: number): GrDirectContext | null {
      const canvas = handlesToCanvas.get(handle)
      if (!canvas) return null
      if (parkingHandleIds.has(handle) && parkingModes.length > 0) {
        const mode = parkingModes.shift()
        if (mode === 'throw') throw new Error('WebKit dropped oldest WebGL context')
        if (mode === 'null') return null
      }
      currentCtx = canvas.gl
      return asDouble<GrDirectContext>({
        delete() {
          deletedGrHandles.push(handle)
        }
      })
    },
    MakeOnScreenGLSurface(): Surface | null {
      if (options?.failOnScreenSurface) return null
      return asDouble<Surface>({ dispose: noop })
    },
    deleteContext(handle: number) {
      deletedHandles.push(handle)
      handlesToCanvas.delete(handle)
    }
  }

  return {
    ck: asDouble<CanvasKit>(ckObj),
    setCurrent: (gl: WebGL2RenderingContext | null) => {
      currentCtx = gl
    },
    getCurrent: () => currentCtx,
    markParkingCanvas(canvas: FakeGLCanvas) {
      for (const [handle, entry] of handlesToCanvas) {
        if (entry === canvas) parkingHandleIds.add(handle)
      }
    },
    getHandleFor(canvas: FakeGLCanvas) {
      for (const [handle, entry] of handlesToCanvas) {
        if (entry === canvas) return handle
      }
      return null
    },
    markNextHandleAsParking() {
      parkingHandleIds.add(nextHandle)
    },
    deletedHandles,
    deletedGrHandles
  }
}

describe('worker WebGL context parking hygiene', () => {
  test('parks CanvasKit on a 1x1 offscreen context only when releasing the current context', () => {
    const mock = createMockCanvasKit()
    const parkingCanvases: FakeGLCanvas[] = []
    const parking = createWebGLContextParking({
      createParkingCanvas: () => {
        const canvas = makeFakeGLCanvas()
        parkingCanvases.push(canvas)
        mock.markNextHandleAsParking()
        return asDouble<OffscreenCanvas>(canvas)
      },
      contextAttributes: { majorVersion: 2 }
    })

    const paneA = makeFakeGLCanvas()
    const paneB = makeFakeGLCanvas()
    const handleA = mock.ck.GetWebGLContext(asDouble<OffscreenCanvas>(paneA), { majorVersion: 2 })
    const handleB = mock.ck.GetWebGLContext(asDouble<OffscreenCanvas>(paneB), { majorVersion: 2 })
    expect(mock.getCurrent()).toBe(paneB.gl)

    // Releasing non-current paneA deletes its handle without creating a parking canvas.
    parking.release(mock.ck, handleA, paneA.gl)
    expect(mock.deletedHandles).toEqual([handleA])
    expect(parkingCanvases).toHaveLength(0)
    expect(mock.getCurrent()).toBe(paneB.gl)

    // Releasing current paneB deletes its handle and parks CanvasKit on a 1x1 canvas.
    parking.release(mock.ck, handleB, paneB.gl)
    expect(mock.deletedHandles).toEqual([handleA, handleB])
    expect(parkingCanvases).toHaveLength(1)
    expect(parkingCanvases[0].width).toBe(1)
    expect(parkingCanvases[0].height).toBe(1)
    expect(mock.getCurrent()).toBe(parkingCanvases[0].gl)
    expect(mock.deletedGrHandles).toHaveLength(1)
  })

  test('replaces the parking context when WebKit drops it (throwing or returning null)', () => {
    const mock = createMockCanvasKit({
      failParkingGrModes: ['ok', 'throw', 'ok', 'null', 'ok']
    })
    const parkingCanvases: FakeGLCanvas[] = []
    const parking = createWebGLContextParking({
      createParkingCanvas: () => {
        const canvas = makeFakeGLCanvas()
        parkingCanvases.push(canvas)
        mock.markNextHandleAsParking()
        return asDouble<OffscreenCanvas>(canvas)
      },
      contextAttributes: { majorVersion: 2 }
    })

    // First release initializes parking #1 and succeeds.
    const c1 = makeFakeGLCanvas()
    const h1 = mock.ck.GetWebGLContext(asDouble<OffscreenCanvas>(c1))
    parking.release(mock.ck, h1, c1.gl)
    const park1Handle = expectDefined(mock.getHandleFor(parkingCanvases[0]), 'park1 handle')
    expect(parkingCanvases).toHaveLength(1)
    expect(mock.getCurrent()).toBe(parkingCanvases[0].gl)

    // Second release hits thrown error on parking #1 -> deletes parking #1 and allocates parking #2.
    const c2 = makeFakeGLCanvas()
    const h2 = mock.ck.GetWebGLContext(asDouble<OffscreenCanvas>(c2))
    parking.release(mock.ck, h2, c2.gl)
    expect(mock.deletedHandles).toContain(park1Handle)
    expect(parkingCanvases).toHaveLength(2)
    expect(mock.getCurrent()).toBe(parkingCanvases[1].gl)

    // Third release hits null GrContext on parking #2 -> deletes parking #2 and allocates parking #3.
    const park2Handle = expectDefined(mock.getHandleFor(parkingCanvases[1]), 'park2 handle')
    const c3 = makeFakeGLCanvas()
    const h3 = mock.ck.GetWebGLContext(asDouble<OffscreenCanvas>(c3))
    parking.release(mock.ck, h3, c3.gl)
    expect(mock.deletedHandles).toContain(park2Handle)
    expect(parkingCanvases).toHaveLength(3)
    expect(mock.getCurrent()).toBe(parkingCanvases[2].gl)
  })

  test('worker WebGL2 allocator parks context on release and on failed surface allocation', () => {
    const parkingCanvases: FakeGLCanvas[] = []
    const mock = createMockCanvasKit()
    const allocator = createWebGL2WorkerSurfaceAllocator({
      createParkingCanvas: () => {
        const canvas = makeFakeGLCanvas()
        parkingCanvases.push(canvas)
        return asDouble<OffscreenCanvas>(canvas)
      }
    })

    const paneCanvas = makeFakeGLCanvas()
    const allocated = allocator.create(mock.ck, {
      canvas: asDouble<OffscreenCanvas>(paneCanvas),
      width: 320,
      height: 200,
      documentColorSpace: 'srgb',
      wideGamutDisplay: false
    })
    expect(allocated).not.toBeNull()
    expect(mock.getCurrent()).toBe(paneCanvas.gl)

    allocated?.releaseContext()
    expect(parkingCanvases).toHaveLength(1)
    expect(mock.getCurrent()).toBe(parkingCanvases[0].gl)

    // Calling releaseContext a second time is an idempotent no-op.
    const deletedCount = mock.deletedHandles.length
    allocated?.releaseContext()
    expect(mock.deletedHandles).toHaveLength(deletedCount)

    // Failed surface allocation also releases and parks its context instead of pinning paneCanvas.
    const failParking: FakeGLCanvas[] = []
    const failMock = createMockCanvasKit({ failOnScreenSurface: true })
    const failAllocator = createWebGL2WorkerSurfaceAllocator({
      createParkingCanvas: () => {
        const canvas = makeFakeGLCanvas()
        failParking.push(canvas)
        return asDouble<OffscreenCanvas>(canvas)
      }
    })
    const failedCanvas = makeFakeGLCanvas()
    expect(
      failAllocator.create(failMock.ck, {
        canvas: asDouble<OffscreenCanvas>(failedCanvas),
        width: 100,
        height: 100,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
    ).toBeNull()
    expect(failParking).toHaveLength(1)
    expect(failMock.getCurrent()).toBe(failParking[0].gl)
  })
})

describe('worker OffscreenCanvas webglcontextlost and webglcontextrestored lifecycle', () => {
  test('attaches cancelable context-loss listeners and removes them cleanly on cleanup', () => {
    const target = new EventfulOffscreenCanvas()
    const events: string[] = []
    const stop = attachCanvasContextListeners(target, {
      onContextLost: () => events.push('lost'),
      onContextRestored: () => events.push('restored')
    })

    const lost1 = new Event('webglcontextlost', { cancelable: true })
    target.dispatchEvent(lost1)
    expect(lost1.defaultPrevented).toBe(true)
    target.dispatchEvent(new Event('webglcontextrestored'))
    expect(events).toEqual(['lost', 'restored'])

    stop()
    const lost2 = new Event('webglcontextlost', { cancelable: true })
    target.dispatchEvent(lost2)
    expect(lost2.defaultPrevented).toBe(false)
    target.dispatchEvent(new Event('webglcontextrestored'))
    expect(events).toEqual(['lost', 'restored'])
  })

  test('pauses rendering while lost, recreates context/surface/fonts/tiles on restore at resized bounds, and cleans up on detach', async () => {
    const prevOffscreen = globalThis.OffscreenCanvas
    Object.assign(globalThis, { OffscreenCanvas: EventfulOffscreenCanvas })

    const origAcquire = fontManager.acquireProvider.bind(fontManager)
    const origRelease = fontManager.releaseProvider.bind(fontManager)
    let acquireCount = 0
    let releaseCount = 0
    fontManager.acquireProvider = (ck) => {
      acquireCount++
      return origAcquire(ck)
    }
    fontManager.releaseProvider = (provider) => {
      releaseCount++
      origRelease(provider)
    }

    const createdSizes: Array<{ width: number; height: number }> = []
    let latestSurface: Surface | null = null
    let contextReleases = 0
    let failNextCreate = false
    let simulateLostGl = false

    const allocator: WorkerSurfaceAllocator = {
      create(ck, request) {
        if (failNextCreate) return null
        const width = Math.max(1, Math.round(request.width))
        const height = Math.max(1, Math.round(request.height))
        const surface = ck.MakeSurface(width, height)
        if (!surface) return null
        createdSizes.push({ width, height })
        latestSurface = surface
        let released = false
        return {
          surface,
          glContext: asDouble<WebGL2RenderingContext>({
            isContextLost: () => simulateLostGl,
            getExtension: () => null
          }),
          presentation: 'srgb',
          sameContext: false,
          releaseContext() {
            if (released) return
            released = true
            contextReleases++
          }
        }
      },
      resize() {
        return null
      }
    }

    const pair = createCanvasTransferPortPair()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: allocator,
      loadCanvasKit: () => Promise.resolve(realCk)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })

    const editor = createEditor()
    const page = editor.graph.getPages()[0]
    const rect = editor.graph.createNode('RECTANGLE', page.id, {
      x: 0,
      y: 0,
      width: 120,
      height: 120,
      fills: [colorToFill({ r: 0.9, g: 0.15, b: 0.15, a: 1 })]
    })

    const acks: WorkerFrameAck[] = []
    const presentations: Array<ColorProfile | null> = []
    const errors: Error[] = []
    const offscreen = new EventfulOffscreenCanvas()

    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-ctx',
      surfaceId: 'surface-ctx',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onFrameAck: (ack) => acks.push(ack),
      onPresentation: (p) => presentations.push(p),
      onError: (err) => errors.push(err)
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      await controller.attach({
        canvas: asDouble<OffscreenCanvas>(offscreen),
        width: 48,
        height: 48,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
      expect(acquireCount).toBe(1)
      expect(releaseCount).toBe(0)

      controller.sendFrame(48, 48, 1)
      await waitFor(() => controller.remoteRenderer.tiledSceneCovered, 'initial render')

      // If WebGL already reports isContextLost() during a resize before the event fires, suppress worker-error.
      simulateLostGl = true
      controller.resize({ width: 52, height: 52, dpr: 1 })
      await sleep(QUIET_MS)
      expect(errors).toHaveLength(0)

      // Trigger webglcontextlost: preventDefault() must be called, renderer & context released, draws paused.
      const lostEvent = new Event('webglcontextlost', { cancelable: true })
      offscreen.dispatchEvent(lostEvent)
      expect(lostEvent.defaultPrevented).toBe(true)
      expect(contextReleases).toBe(1)
      expect(releaseCount).toBe(1)

      const ackCountWhileLost = acks.length
      // Mutate scene and send render + resize while context is lost.
      editor.graph.updateNode(rect.id, {
        fills: [colorToFill({ r: 0.1, g: 0.8, b: 0.25, a: 1 })]
      })
      editor.state.sceneVersion++
      editor.state.renderVersion++
      controller.resize({ width: 80, height: 60, dpr: 1 })
      controller.sendFrame(80, 60, 1)
      await sleep(QUIET_MS)
      expect(acks).toHaveLength(ackCountWhileLost)
      expect(errors).toHaveLength(0)

      // Trigger webglcontextrestored: recreates surface at 80×60, re-acquires font provider, renders green rect.
      simulateLostGl = false
      offscreen.dispatchEvent(new Event('webglcontextrestored'))
      await waitFor(
        () => acks.length > ackCountWhileLost && controller.remoteRenderer.tiledSceneCovered,
        'post-restore render'
      )
      expect(createdSizes.at(-1)).toEqual({ width: 80, height: 60 })
      expect(acquireCount).toBe(2)
      expect(presentations.at(-1)).toBe('srgb')
      const restoredPixels = readSurfaceRGBA(
        realCk,
        expectDefined(latestSurface, 'restored surface'),
        80,
        60
      )
      expect(restoredPixels[1]).toBeGreaterThan(180)
      expect(restoredPixels[0]).toBeLessThan(60)

      // While released (KeepAlive deactivated), context loss/restore must NOT resurrect a renderer.
      controller.release()
      await waitFor(() => contextReleases === 2, 'released context')
      const createsBeforeReleasedEvent = createdSizes.length
      offscreen.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
      offscreen.dispatchEvent(new Event('webglcontextrestored'))
      await sleep(QUIET_MS)
      expect(createdSizes).toHaveLength(createsBeforeReleasedEvent)

      // Restore via KeepAlive, then fail context restoration to verify surface-presentation: null + worker-error.
      await controller.restore({
        width: 80,
        height: 60,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
      failNextCreate = true
      offscreen.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
      offscreen.dispatchEvent(new Event('webglcontextrestored'))
      await waitFor(() => errors.length === 1, 'context restore error reported')
      expect(presentations.at(-1)).toBeNull()

      // Detach cleans up listeners so later events on the canvas are neither prevented nor handled.
      controller.dispose()
      await sleep(QUIET_MS)
      failNextCreate = false
      const afterDetach = new Event('webglcontextlost', { cancelable: true })
      offscreen.dispatchEvent(afterDetach)
      expect(afterDetach.defaultPrevented).toBe(false)
      const createsAfterDetach = createdSizes.length
      offscreen.dispatchEvent(new Event('webglcontextrestored'))
      await sleep(QUIET_MS)
      expect(createdSizes).toHaveLength(createsAfterDetach)
    } finally {
      fontManager.acquireProvider = origAcquire
      fontManager.releaseProvider = origRelease
      host.dispose()
      runtime.dispose()
      Object.assign(globalThis, { OffscreenCanvas: prevOffscreen })
    }
  })
})
