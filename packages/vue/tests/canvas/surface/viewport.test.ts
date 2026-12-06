import { describe, expect, test } from 'bun:test'

import { noop } from 'es-toolkit'
import { Window } from 'happy-dom'
import { effectScope, nextTick, ref } from 'vue'

import { createEditor } from '@open-pencil/core'
import type {
  CanvasWorkerEndpoint,
  WorkerCommand,
  WorkerEvent
} from '@open-pencil/core/canvas/worker'
import { type ColorProfile, SceneGraph } from '@open-pencil/scene-graph'
import { sleep } from '@open-pencil/std/timing'
import { asDouble } from '@open-pencil/test-support/doubles'

import {
  createCanvasSurfaceManager,
  useCanvasSurfaceLifecycle
} from '#vue/canvas/surface/lifecycle'
import { createCanvasOriginTracker } from '#vue/canvas/surface/origin'
import { createPresentationReporter } from '#vue/canvas/surface/presented'
import { createCanvasRenderLoop } from '#vue/canvas/surface/render-loop'
import { useCanvasResizeObserver } from '#vue/canvas/surface/resize-observer'
import { createWorkerCanvasSurface } from '#vue/canvas/surface/worker-surface'

/** Brief microtask wait for scripted worker replies. */
const TURN_MS = 10

class FakeOffscreenCanvas {
  width = 1
  height = 1
}

function createScriptedWorker(
  onCommand?: (command: WorkerCommand, send: (event: WorkerEvent) => void) => void
) {
  const received: WorkerCommand[] = []
  let terminated = false

  function send(event: WorkerEvent) {
    queueMicrotask(() => {
      if (terminated) return
      endpoint.onmessage?.(new MessageEvent<unknown>('message', { data: structuredClone(event) }))
    })
  }

  const endpoint: CanvasWorkerEndpoint = {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    postMessage(message: unknown) {
      if (terminated) return
      const command = message as WorkerCommand
      received.push(command)
      onCommand?.(command, send)
    },
    start: noop,
    close: noop,
    terminate() {
      terminated = true
    }
  }

  return { endpoint, received, send }
}

function createManualRAF() {
  let nextId = 1
  const callbacks = new Map<number, FrameRequestCallback>()
  return {
    requestAnimationFrame(cb: FrameRequestCallback): number {
      const id = nextId++
      callbacks.set(id, cb)
      return id
    },
    cancelAnimationFrame(id: number): void {
      callbacks.delete(id)
    },
    pendingCount: () => callbacks.size,
    flush(): void {
      const batch = [...callbacks.entries()]
      callbacks.clear()
      for (const [id, cb] of batch) cb(id)
    }
  }
}

function createMockMatchMedia(getDpr: () => number, getWideGamut: () => boolean) {
  const listeners = new Map<string, Set<(event: { matches: boolean; media: string }) => void>>()
  const matchesQuery = (query: string) => {
    if (query === '(color-gamut: p3)') return getWideGamut()
    const match = /^\(resolution:\s*([0-9.]+)dppx\)$/.exec(query)
    if (match) return Number(match[1]) === getDpr()
    return false
  }

  return {
    matchMedia(query: string): MediaQueryList {
      let queryListeners = listeners.get(query)
      if (!queryListeners) {
        queryListeners = new Set()
        listeners.set(query, queryListeners)
      }
      const add = (cb: (event: { matches: boolean; media: string }) => void) =>
        queryListeners.add(cb)
      const remove = (cb: (event: { matches: boolean; media: string }) => void) =>
        queryListeners.delete(cb)
      return asDouble<MediaQueryList>({
        media: query,
        get matches() {
          return matchesQuery(query)
        },
        addEventListener: (
          _type: string,
          cb: (event: { matches: boolean; media: string }) => void
        ) => add(cb),
        removeEventListener: (
          _type: string,
          cb: (event: { matches: boolean; media: string }) => void
        ) => remove(cb),
        addListener: add,
        removeListener: remove
      })
    },
    notifyAll() {
      const entries = Array.from(listeners.entries())
      for (const [query, set] of entries) {
        const event = { matches: matchesQuery(query), media: query }
        const snapshot = Array.from(set)
        for (const cb of snapshot) cb(event)
      }
    }
  }
}

async function withViewportTestEnv<T>(
  fn: (ctx: {
    happy: Window
    raf: ReturnType<typeof createManualRAF>
    setDpr: (dpr: number) => void
    setWideGamut: (wide: boolean) => void
    createCanvas: (rect: { left: number; top: number; right: number; bottom: number }) => {
      canvas: HTMLCanvasElement
      setRect: (next: { left: number; top: number; right: number; bottom: number }) => void
      lockBitmapSize: () => void
    }
  }) => Promise<T>
): Promise<T> {
  const happy = new Window({ url: 'https://open-pencil.test/' })
  const raf = createManualRAF()
  let dpr = 1
  let wideGamut = false
  const media = createMockMatchMedia(
    () => dpr,
    () => wideGamut
  )
  Object.defineProperties(happy.window, {
    devicePixelRatio: { configurable: true, get: () => dpr },
    matchMedia: { configurable: true, value: media.matchMedia },
    requestAnimationFrame: { configurable: true, value: raf.requestAnimationFrame },
    cancelAnimationFrame: { configurable: true, value: raf.cancelAnimationFrame }
  })

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    OffscreenCanvas: globalThis.OffscreenCanvas,
    Worker: globalThis.Worker,
    ResizeObserver: globalThis.ResizeObserver
  }

  class NoopResizeObserver {
    observe = noop
    unobserve = noop
    disconnect = noop
  }

  Object.assign(globalThis, {
    window: happy.window,
    document: happy.document,
    navigator: happy.navigator,
    getComputedStyle: happy.window.getComputedStyle.bind(happy.window),
    requestAnimationFrame: raf.requestAnimationFrame,
    cancelAnimationFrame: raf.cancelAnimationFrame,
    OffscreenCanvas: FakeOffscreenCanvas,
    Worker: noop,
    ResizeObserver: NoopResizeObserver
  })

  try {
    return await fn({
      happy,
      raf,
      setDpr(next: number) {
        dpr = next
        media.notifyAll()
      },
      setWideGamut(next: boolean) {
        wideGamut = next
        media.notifyAll()
      },
      createCanvas(initialRect) {
        let currentRect = { ...initialRect }
        const canvas = asDouble<HTMLCanvasElement>(happy.document.createElement('canvas'))
        canvas.getBoundingClientRect = () =>
          ({
            ...currentRect,
            width: currentRect.right - currentRect.left,
            height: currentRect.bottom - currentRect.top,
            x: currentRect.left,
            y: currentRect.top,
            toJSON: () => ({})
          }) as DOMRect
        Object.defineProperty(canvas, 'transferControlToOffscreen', {
          configurable: true,
          value: () => asDouble<OffscreenCanvas>(new FakeOffscreenCanvas())
        })
        return {
          canvas,
          setRect(next) {
            currentRect = { ...next }
          },
          lockBitmapSize() {
            for (const prop of ['width', 'height'] as const) {
              Object.defineProperty(canvas, prop, {
                configurable: true,
                get: () => 200,
                set: () => {
                  throw new DOMException(
                    `Cannot write canvas.${prop} post-transfer`,
                    'InvalidStateError'
                  )
                }
              })
            }
          }
        }
      }
    })
  } finally {
    Object.assign(globalThis, prev)
    await happy.close()
  }
}

const emptyPlaceholders = () => ({ stickyPlaceholder: null, connectorLabelPlaceholder: null })
const visibleMemory = () => ({ hidden: false })

function createBootstrapSurface(
  editor: ReturnType<typeof createEditor>,
  endpoint: CanvasWorkerEndpoint,
  extra: Partial<Parameters<typeof createWorkerCanvasSurface>[0]> = {}
) {
  return createWorkerCanvasSurface({
    editor,
    options: { layer: 'scene', workerFactory: () => endpoint, ...extra.options },
    isDestroyed: () => false,
    shouldShowRulers: () => false,
    placeOrigin: extra.placeOrigin ?? noop,
    reportPresented: createPresentationReporter(editor, { layer: 'scene' }),
    getPlaceholders: emptyPlaceholders,
    getTileMemory: visibleMemory,
    isWideGamutDisplay: extra.isWideGamutDisplay,
    ensureLocalRenderer: false
  })
}

describe('worker surface viewport coalescing, whole-pixel resize, DPR, and P3', () => {
  test('coalesces rapid pan, zoom, and navigation phase changes into one posted render per host frame', async () => {
    await withViewportTestEnv(async ({ raf, createCanvas }) => {
      const editor = createEditor()
      const { canvas } = createCanvas({ left: 0, top: 0, right: 400, bottom: 300 })
      const worker = createScriptedWorker((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
        } else if (command.type === 'attach-surface') {
          send({
            type: 'surface-ready',
            requestId: command.requestId,
            surfaceId: command.surfaceId,
            presentation: 'srgb'
          })
        }
      })

      const surface = createBootstrapSurface(editor, worker.endpoint)
      const loop = createCanvasRenderLoop(
        editor,
        () => {
          surface.renderNow()
          loop.markRendered()
        },
        { layer: 'scene' }
      )

      const startPromise = surface.start(canvas)
      await sleep(TURN_MS)
      raf.flush()
      expect(await startPromise).toBe('started')
      surface.renderNow()
      loop.markRendered()

      const renders = () => worker.received.filter((c) => c.type === 'render')
      expect(renders()).toHaveLength(1)

      // Burst multiple pan/zoom/navigation updates within one host frame.
      editor.setNavigationPhase('pan', 10)
      editor.pan(15, -5)
      editor.pan(25, 10)
      editor.setNavigationPhase('settling', 15)
      editor.setNavigationPhase('zoom', 20)
      editor.setZoomAroundPoint(2, 100, 100)
      expect(raf.pendingCount()).toBe(1)
      expect(renders()).toHaveLength(1)

      raf.flush()
      expect(renders()).toHaveLength(2)
      const latest = renders().at(-1)
      expect(latest?.type).toBe('render')
      if (latest?.type === 'render') {
        expect(latest.state.panX).toBe(editor.state.panX)
        expect(latest.state.panY).toBe(editor.state.panY)
        expect(latest.state.zoom).toBe(2)
        expect(latest.state.navigation.phase).toBe('zoom')
        expect(latest.state.navigation.generation).toBe(2)
      }

      // Updating only lastInputAt on the same phase & generation must NOT send a redundant render.
      editor.setNavigationPhase('zoom', 99)
      raf.flush()
      expect(renders()).toHaveLength(2)

      // Changing navigation phase without requestRepaint DOES post one coalesced render.
      editor.setNavigationPhase('settling', 100)
      raf.flush()
      expect(renders()).toHaveLength(3)
      const settledCmd = renders().at(-1)
      if (settledCmd?.type === 'render') {
        expect(settledCmd.state.navigation.phase).toBe('settling')
      }

      // Reversing pan direction within one frame coalesces to the reversed final pan & bumped generation.
      editor.setNavigationPhase('pan', 110)
      editor.pan(-80, 0)
      editor.pan(120, -40)
      raf.flush()
      expect(renders()).toHaveLength(4)
      const reversedCmd = renders().at(-1)
      if (reversedCmd?.type === 'render') {
        expect(reversedCmd.state.panX).toBe(editor.state.panX)
        expect(reversedCmd.state.panY).toBe(editor.state.panY)
        expect(reversedCmd.state.navigation.phase).toBe('pan')
        expect(reversedCmd.state.navigation.generation).toBe(3)
      }

      loop.pause()
      surface.destroy()
    })
  })

  test('snaps CSS size and margins to whole pixels, emits onViewportResize/onViewportMove without writing canvas.width/height, and forwards cross-display DPR changes', async () => {
    await withViewportTestEnv(async ({ raf, setDpr, createCanvas }) => {
      setDpr(2)
      const editor = createEditor()
      const { canvas, setRect, lockBitmapSize } = createCanvas({
        left: 10.4,
        top: 20.6,
        right: 210.7,
        bottom: 120.2
      })
      const resizes: Array<[number, number]> = []
      const moves: Array<[number, number]> = []
      const origin = createCanvasOriginTracker((dx, dy) => moves.push([dx, dy]))
      const worker = createScriptedWorker((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
        } else if (command.type === 'attach-surface') {
          lockBitmapSize()
          send({
            type: 'surface-ready',
            requestId: command.requestId,
            surfaceId: command.surfaceId,
            presentation: 'srgb'
          })
        }
      })

      const surface = createBootstrapSurface(editor, worker.endpoint, {
        options: { onViewportResize: (w, h) => resizes.push([w, h]) },
        placeOrigin: (point) => origin.place(point)
      })

      const startPromise = surface.start(canvas)
      await sleep(TURN_MS)
      raf.flush()
      expect(await startPromise).toBe('started')

      // Rounded box: left=10, top=21, right=211 -> width=201, bottom=120 -> height=99.
      expect(resizes).toEqual([[201, 99]])
      expect(moves).toEqual([])
      expect(canvas.style.width).toBe('201px')
      expect(canvas.style.height).toBe('99px')
      expect(Number.parseFloat(canvas.style.marginLeft)).toBeCloseTo(-0.4, 5)
      expect(Number.parseFloat(canvas.style.marginTop)).toBeCloseTo(0.4, 5)

      // attach-surface receives CSS pixels + dpr (not pre-multiplied bitmap pixels).
      const attachCmd = worker.received.find((c) => c.type === 'attach-surface')
      expect(attachCmd?.type).toBe('attach-surface')
      if (attachCmd?.type === 'attach-surface') {
        expect({ width: attachCmd.width, height: attachCmd.height, dpr: attachCmd.dpr }).toEqual({
          width: 201,
          height: 99,
          dpr: 2
        })
      }

      // Shift and resize post-transfer without ever touching canvas.width / canvas.height.
      setRect({ left: 50.3, top: 20.6, right: 310.8, bottom: 160.4 })
      expect(() => surface.resize(canvas)).not.toThrow()
      expect(resizes.at(-1)).toEqual([261, 139])
      expect(moves).toEqual([[40, 0]])
      expect(canvas.style.width).toBe('261px')
      expect(canvas.style.height).toBe('139px')

      // Wire useCanvasResizeObserver and simulate dragging window from 2x display to 1.5x display.
      const canvasRef = ref<HTMLCanvasElement | null>(canvas)
      const scope = effectScope()
      scope.run(() => {
        useCanvasResizeObserver({
          canvasRef,
          isReady: surface.isActive,
          resizeCanvas: (el) => surface.resize(el)
        })
      })

      await nextTick()
      setDpr(1.5)
      await nextTick()
      await nextTick()
      raf.flush()

      const resizeCmds = worker.received.filter((c) => c.type === 'resize-surface')
      expect(resizeCmds.at(-1)).toMatchObject({ width: 261, height: 139, dpr: 1.5 })
      const renderCmd = worker.received.findLast((c) => c.type === 'render')
      expect(renderCmd?.type).toBe('render')
      if (renderCmd?.type === 'render') {
        expect(renderCmd.state.dpr).toBe(1.5)
      }

      // Move again (1.5x -> 1x) to prove the matchMedia listener re-armed for the new DPR.
      setDpr(1)
      await nextTick()
      await nextTick()
      raf.flush()
      expect(worker.received.findLast((c) => c.type === 'resize-surface')).toMatchObject({
        width: 261,
        height: 139,
        dpr: 1
      })

      scope.stop()
      surface.destroy()
    })
  })

  test('syncs wide-gamut P3 presentation on in-flight attach drift, failure null report, and reactive shouldSuspendRender', async () => {
    await withViewportTestEnv(async ({ raf, setWideGamut, createCanvas }) => {
      setWideGamut(true)

      // 1. Attach error reports presentation null.
      const failPresentations: Array<ColorProfile | null> = []
      const failEditor = createEditor()
      const failCanvas = createCanvas({ left: 0, top: 0, right: 200, bottom: 100 }).canvas
      const failWorker = createScriptedWorker((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
        } else if (command.type === 'attach-surface') {
          send({
            type: 'surface-error',
            requestId: command.requestId,
            surfaceId: command.surfaceId,
            error: 'P3 surface rejected'
          })
        }
      })
      const failSurface = createBootstrapSurface(failEditor, failWorker.endpoint, {
        options: { onPresentation: (profile) => failPresentations.push(profile) },
        isWideGamutDisplay: () => true
      })
      const failPromise = failSurface.start(failCanvas)
      await sleep(TURN_MS)
      raf.flush()
      await expect(failPromise).rejects.toThrow('P3 surface rejected')
      expect(failPresentations).toEqual([null])
      failSurface.destroy()

      // 2. Document color space changes while attach is in flight + deduplicated reactive suspension.
      const editor = createEditor()
      const canvas = createCanvas({ left: 0, top: 0, right: 200, bottom: 100 }).canvas
      const canvasRef = ref<HTMLCanvasElement | null>(canvas)
      const suspended = ref(false)
      const presentations: Array<ColorProfile | null> = []
      let releaseAttach: () => void = noop

      const worker = createScriptedWorker((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
        } else if (command.type === 'attach-surface') {
          releaseAttach = () =>
            send({
              type: 'surface-ready',
              requestId: command.requestId,
              surfaceId: command.surfaceId,
              presentation:
                command.documentColorSpace === 'display-p3' && command.wideGamutDisplay
                  ? 'display-p3'
                  : 'srgb'
            })
        } else if (command.type === 'resize-surface') {
          const next: ColorProfile =
            command.documentColorSpace === 'display-p3' && command.wideGamutDisplay
              ? 'display-p3'
              : 'srgb'
          send({ type: 'surface-presentation', surfaceId: command.surfaceId, presentation: next })
        }
      })

      const scope = effectScope()
      const lifecycle = { destroyed: false }
      let manager: ReturnType<typeof createCanvasSurfaceManager> | null = null
      scope.run(() => {
        manager = createCanvasSurfaceManager({
          editor,
          canvasRef,
          options: {
            layer: 'scene',
            workerFactory: () => worker.endpoint,
            shouldSuspendRender: () => suspended.value,
            onPresentation: (profile) => presentations.push(profile)
          },
          getCanvasKit: () => null,
          isDestroyed: () => lifecycle.destroyed,
          shouldShowRulers: () => false,
          isWideGamutDisplay: () => true
        })
        useCanvasSurfaceLifecycle({
          canvasRef,
          surface: manager,
          setCanvasKit: noop,
          getCanvasKitValue: () => null,
          lifecycle,
          shouldSuspendRender: () => suspended.value
        })
      })

      await sleep(TURN_MS)
      raf.flush()
      await sleep(TURN_MS)

      // Switch to Display P3 while attach-surface is still awaiting surface-ready.
      await editor.setDocumentColorSpace('display-p3')
      releaseAttach()
      await sleep(TURN_MS)
      await sleep(TURN_MS)

      const p3Resize = worker.received.find(
        (c) => c.type === 'resize-surface' && c.documentColorSpace === 'display-p3'
      )
      expect(p3Resize).toBeDefined()
      expect(presentations.at(-1)).toBe('display-p3')

      // Replacing with an sRGB graph refreshes presentation back to sRGB.
      editor.replaceGraph(new SceneGraph())
      await sleep(TURN_MS)
      expect(presentations.at(-1)).toBe('srgb')

      // Reactive shouldSuspendRender sends set-suspended immediately without any editor event, deduplicated.
      suspended.value = true
      await nextTick()
      suspended.value = true
      await nextTick()
      suspended.value = false
      await nextTick()
      const suspendCmds = worker.received.filter((c) => c.type === 'set-suspended')
      expect(suspendCmds.map((c) => (c.type === 'set-suspended' ? c.suspended : null))).toEqual([
        true,
        false
      ])

      scope.stop()
    })
  })
})
