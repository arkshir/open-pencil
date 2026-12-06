import { describe, expect, test } from 'bun:test'

import { noop } from 'es-toolkit'
import { Window } from 'happy-dom'

import { createEditor, type RenderVersions } from '@open-pencil/core'
import type {
  CanvasWorkerEndpoint,
  WorkerCommand,
  WorkerEvent
} from '@open-pencil/core/canvas/worker'
import type { ViewportTransform } from '@open-pencil/core/geometry'
import { sleep } from '@open-pencil/std/timing'
import { asDouble } from '@open-pencil/test-support/doubles'

import { createCanvasSurfaceManager } from '#vue/canvas/surface/lifecycle'
import { createPresentationReporter } from '#vue/canvas/surface/presented'
import {
  createWorkerCanvasSurface,
  shouldUseCanvasWorker
} from '#vue/canvas/surface/worker-surface'
import { messageStores, setLocale } from '#vue/i18n'

/** Brief turn wait so queued worker microtasks flush before assertions. */
const WORKER_TURN_MS = 10

class FakeOffscreenCanvas {
  width = 1
  height = 1
}

function createScriptedEndpoint(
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

  return {
    endpoint,
    received,
    send,
    isTerminated: () => terminated,
    crash(message: string) {
      queueMicrotask(() => {
        if (terminated) return
        endpoint.onerror?.(new ErrorEvent('error', { message }))
      })
    }
  }
}

async function withMockCanvasGlobals<T>(
  fn: (helpers: {
    createCanvas: (withTransfer: boolean) => {
      canvas: HTMLCanvasElement
      transferCount: () => number
      lockBitmapSize: () => void
    }
  }) => Promise<T>
): Promise<T> {
  const happy = new Window({ url: 'https://open-pencil.test/' })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevNavigator = globalThis.navigator
  const prevGetComputedStyle = globalThis.getComputedStyle
  const prevRAF = globalThis.requestAnimationFrame
  const prevCAF = globalThis.cancelAnimationFrame
  const prevOffscreen = globalThis.OffscreenCanvas
  const prevWorker = globalThis.Worker

  Object.assign(globalThis, {
    window: happy.window,
    document: happy.document,
    navigator: happy.navigator,
    getComputedStyle: happy.window.getComputedStyle.bind(happy.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0))
      return 1
    },
    cancelAnimationFrame: noop,
    OffscreenCanvas: FakeOffscreenCanvas,
    Worker: noop
  })

  try {
    return await fn({
      createCanvas(withTransfer: boolean) {
        const canvas = asDouble<HTMLCanvasElement>(happy.document.createElement('canvas'))
        let transfers = 0
        let locked = false
        canvas.getBoundingClientRect = () =>
          ({
            left: 10,
            top: 20,
            right: 210,
            bottom: 120,
            width: 200,
            height: 100,
            x: 10,
            y: 20,
            toJSON: () => ({})
          }) as DOMRect
        if (withTransfer) {
          Object.defineProperty(canvas, 'transferControlToOffscreen', {
            configurable: true,
            value: () => {
              if (locked) throw new DOMException('Already transferred', 'InvalidStateError')
              transfers++
              locked = true
              return asDouble<OffscreenCanvas>(new FakeOffscreenCanvas())
            }
          })
        } else {
          Object.defineProperty(canvas, 'transferControlToOffscreen', {
            configurable: true,
            value: undefined
          })
        }
        const lockBitmapSize = () => {
          for (const prop of ['width', 'height'] as const) {
            Object.defineProperty(canvas, prop, {
              configurable: true,
              get: () => (prop === 'width' ? 200 : 100),
              set: () => {
                throw new DOMException(
                  `Cannot resize ${prop} after transferControlToOffscreen`,
                  'InvalidStateError'
                )
              }
            })
          }
        }
        return { canvas, transferCount: () => transfers, lockBitmapSize }
      }
    })
  } finally {
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      navigator: prevNavigator,
      getComputedStyle: prevGetComputedStyle,
      requestAnimationFrame: prevRAF,
      cancelAnimationFrame: prevCAF,
      OffscreenCanvas: prevOffscreen,
      Worker: prevWorker
    })
    await happy.close()
  }
}

describe('useCanvas worker mode selection and fault fallback', () => {
  test('selects worker mode under auto only for scene layer without preserveDrawingBuffer', () => {
    expect(shouldUseCanvasWorker({ layer: 'scene' })).toBe(true)
    expect(shouldUseCanvasWorker({ layer: 'scene', worker: 'auto' })).toBe(true)
    expect(shouldUseCanvasWorker({ layer: 'scene', preserveDrawingBuffer: true })).toBe(false)
    expect(shouldUseCanvasWorker({ layer: 'scene', worker: 'off' })).toBe(false)
    expect(shouldUseCanvasWorker({ layer: 'full' })).toBe(false)
    expect(shouldUseCanvasWorker({ layer: 'overlays' })).toBe(false)
    expect(shouldUseCanvasWorker(undefined)).toBe(false)
    expect(shouldUseCanvasWorker({ layer: 'full', worker: 'always' })).toBe(true)
  })

  test('falls back cleanly without spawning a worker when transferControlToOffscreen is missing', async () => {
    await withMockCanvasGlobals(async ({ createCanvas }) => {
      const editor = createEditor()
      const { canvas } = createCanvas(false)
      let factoryCalls = 0
      const surface = createWorkerCanvasSurface({
        editor,
        options: {
          layer: 'scene',
          workerFactory: () => {
            factoryCalls++
            return createScriptedEndpoint().endpoint
          }
        },
        isDestroyed: () => false,
        shouldShowRulers: () => false,
        placeOrigin: noop,
        reportPresented: createPresentationReporter(editor, { layer: 'scene' }),
        getPlaceholders: () => ({ stickyPlaceholder: null, connectorLabelPlaceholder: null }),
        getTileMemory: () => ({ hidden: false }),
        ensureLocalRenderer: false
      })

      expect(await surface.start(canvas)).toBe('fallback')
      expect(factoryCalls).toBe(0)
      surface.destroy()
    })
  })

  test('falls back cleanly when worker: off or preserveDrawingBuffer: true is set', async () => {
    await withMockCanvasGlobals(async ({ createCanvas }) => {
      const editor = createEditor()
      for (const options of [
        { layer: 'scene' as const, worker: 'off' as const },
        { layer: 'scene' as const, preserveDrawingBuffer: true }
      ]) {
        const { canvas, transferCount } = createCanvas(true)
        let factoryCalls = 0
        const surface = createWorkerCanvasSurface({
          editor,
          options: {
            ...options,
            workerFactory: () => {
              factoryCalls++
              return createScriptedEndpoint().endpoint
            }
          },
          isDestroyed: () => false,
          shouldShowRulers: () => false,
          placeOrigin: noop,
          reportPresented: createPresentationReporter(editor, { layer: 'scene' }),
          getPlaceholders: () => ({ stickyPlaceholder: null, connectorLabelPlaceholder: null }),
          getTileMemory: () => ({ hidden: false }),
          ensureLocalRenderer: false
        })

        expect(await surface.start(canvas)).toBe('fallback')
        expect(factoryCalls).toBe(0)
        expect(transferCount()).toBe(0)
        surface.destroy()
      }
    })
  })

  test('falls back before calling transferControlToOffscreen when worker bootstrap fails', async () => {
    await withMockCanvasGlobals(async ({ createCanvas }) => {
      const editor = createEditor()
      const { canvas, transferCount } = createCanvas(true)
      const scripted = createScriptedEndpoint((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-error', requestId: command.requestId, error: 'wasm load failed' })
        }
      })

      const surface = createWorkerCanvasSurface({
        editor,
        options: {
          layer: 'scene',
          workerFactory: () => scripted.endpoint
        },
        isDestroyed: () => false,
        shouldShowRulers: () => false,
        placeOrigin: noop,
        reportPresented: createPresentationReporter(editor, { layer: 'scene' }),
        getPlaceholders: () => ({ stickyPlaceholder: null, connectorLabelPlaceholder: null }),
        getTileMemory: () => ({ hidden: false }),
        ensureLocalRenderer: false
      })

      expect(await surface.start(canvas)).toBe('fallback')
      expect(transferCount()).toBe(0)
      expect(scripted.isTerminated()).toBe(true)
      expect(canvas.dataset.renderThread).toBeUndefined()
      surface.destroy()
    })
  })

  test('waits for worker surface-ready before resolving, throws on surface-error, never resizes transferred canvas width/height, and handles KeepAlive release/restore', async () => {
    await withMockCanvasGlobals(async ({ createCanvas }) => {
      // 1. Post-transfer surface-error rejects without marking ready.
      const failingEditor = createEditor()
      const failing = createCanvas(true)
      const failingWorker = createScriptedEndpoint((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
        } else if (command.type === 'attach-surface') {
          send({
            type: 'surface-error',
            requestId: command.requestId,
            surfaceId: command.surfaceId,
            error: 'No WebGL2'
          })
        }
      })
      const failingSurface = createWorkerCanvasSurface({
        editor: failingEditor,
        options: { layer: 'scene', workerFactory: () => failingWorker.endpoint },
        isDestroyed: () => false,
        shouldShowRulers: () => false,
        placeOrigin: noop,
        reportPresented: createPresentationReporter(failingEditor, { layer: 'scene' }),
        getPlaceholders: () => ({ stickyPlaceholder: null, connectorLabelPlaceholder: null }),
        getTileMemory: () => ({ hidden: false }),
        ensureLocalRenderer: false
      })
      await expect(failingSurface.start(failing.canvas)).rejects.toThrow('No WebGL2')
      expect(failing.canvas.dataset.ready).toBeUndefined()
      expect(failing.canvas.dataset.surfaceError).toBe('webgl')
      failingSurface.destroy()

      // 2. Successful start, frame ack forwarding, resize without .width/.height write, and KeepAlive.
      const editor = createEditor()
      const { canvas, transferCount, lockBitmapSize } = createCanvas(true)
      const frames: ViewportTransform[] = []
      const presented: RenderVersions[] = []
      editor.onEditorEvent('render:presented', (versions) => presented.push(versions))

      const attachGate: { release: () => void } = { release: noop }
      let surfaceId = ''
      const worker = createScriptedEndpoint((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
        } else if (command.type === 'attach-surface') {
          surfaceId = command.surfaceId
          lockBitmapSize()
          attachGate.release = () =>
            send({
              type: 'surface-ready',
              requestId: command.requestId,
              surfaceId: command.surfaceId,
              presentation: 'srgb'
            })
        } else if (command.type === 'restore-surface') {
          send({
            type: 'surface-ready',
            requestId: command.requestId,
            surfaceId: command.surfaceId,
            presentation: 'srgb'
          })
        }
      })

      const surface = createWorkerCanvasSurface({
        editor,
        options: {
          layer: 'scene',
          workerFactory: () => worker.endpoint,
          onFrame: (view) => frames.push(view)
        },
        isDestroyed: () => false,
        shouldShowRulers: () => false,
        placeOrigin: noop,
        reportPresented: createPresentationReporter(editor, { layer: 'scene' }),
        getPlaceholders: () => ({ stickyPlaceholder: null, connectorLabelPlaceholder: null }),
        getTileMemory: () => ({ hidden: false }),
        ensureLocalRenderer: false
      })

      let started = false
      const startPromise = surface.start(canvas).then((result) => {
        started = result === 'started'
        return result
      })
      await sleep(WORKER_TURN_MS)
      expect(started).toBe(false)
      expect(canvas.dataset.ready).toBeUndefined()

      attachGate.release()
      expect(await startPromise).toBe('started')
      expect(canvas.dataset.renderThread).toBe('worker')
      expect(canvas.dataset.ready).toBe('1')
      expect(transferCount()).toBe(1)

      // Send a frame then bump live editor versions before the ack lands.
      editor.state.panX = 25
      editor.state.panY = -10
      editor.state.zoom = 1.25
      editor.state.renderVersion = 2
      editor.state.sceneVersion = 2
      surface.renderNow()
      const lastRender = worker.received.findLast((cmd) => cmd.type === 'render')
      expect(lastRender?.type).toBe('render')

      editor.state.renderVersion = 9
      worker.send({
        type: 'frame-ack',
        surfaceId,
        pageId: editor.state.currentPageId,
        documentRevision: lastRender?.type === 'render' ? lastRender.documentRevision : 1,
        frameSequence: lastRender?.type === 'render' ? lastRender.frameSequence : 1,
        renderVersion: 2,
        sceneVersion: 2,
        navigationGeneration: 0,
        drawnView: { panX: 25, panY: -10, zoom: 1.25 },
        tiledSceneCovered: true,
        tiledScenePending: false,
        tiledSceneBackgroundPending: false,
        visibleTileProgress: 1,
        hasPendingWork: false
      })
      await sleep(WORKER_TURN_MS)
      expect(frames).toEqual([{ panX: 25, panY: -10, zoom: 1.25 }])
      expect(presented).toEqual([{ renderVersion: 2, sceneVersion: 2 }])

      // Resize must NOT touch canvas.width / canvas.height (lockBitmapSize throws if touched).
      expect(() => surface.resize(canvas)).not.toThrow()
      expect(worker.received.some((cmd) => cmd.type === 'resize-surface')).toBe(true)

      // KeepAlive release + restore reuses the retained OffscreenCanvas without re-transferring.
      surface.release(canvas)
      expect(canvas.dataset.ready).toBeUndefined()
      expect(worker.received.some((cmd) => cmd.type === 'release-surface')).toBe(true)

      await surface.restore(canvas)
      expect(transferCount()).toBe(1)
      expect(canvas.dataset.ready).toBe('1')
      expect(worker.received.some((cmd) => cmd.type === 'restore-surface')).toBe(true)

      surface.destroy()
    })
  })

  test('forwards localized stickyPlaceholder and connectorLabelPlaceholder on init, mid-attach, and locale switches', async () => {
    await withMockCanvasGlobals(async ({ createCanvas }) => {
      setLocale('en')
      await sleep(WORKER_TURN_MS)
      const initialMessages = messageStores.editor.get()

      const editor = createEditor()
      const { canvas } = createCanvas(true)
      const attachGate: { release: () => void } = { release: noop }
      const worker = createScriptedEndpoint((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
        } else if (command.type === 'attach-surface') {
          attachGate.release = () =>
            send({
              type: 'surface-ready',
              requestId: command.requestId,
              surfaceId: command.surfaceId,
              presentation: 'srgb'
            })
        }
      })

      const manager = createCanvasSurfaceManager({
        editor,
        canvasRef: { value: canvas },
        options: { layer: 'scene', workerFactory: () => worker.endpoint },
        getCanvasKit: () => null,
        isDestroyed: () => false,
        shouldShowRulers: () => false
      })

      try {
        const startPromise = manager.startWorker(canvas)
        await sleep(WORKER_TURN_MS)

        const attach = worker.received.find((cmd) => cmd.type === 'attach-surface')
        expect(attach?.type).toBe('attach-surface')
        if (attach?.type === 'attach-surface') {
          expect(attach.placeholders).toEqual({
            stickyPlaceholder: initialMessages.stickyPlaceholder,
            connectorLabelPlaceholder: initialMessages.connectorLabelPlaceholder
          })
        }

        // Switch locale while attach-surface is still awaiting surface-ready.
        setLocale('fr')
        await sleep(WORKER_TURN_MS)
        const frMessages = messageStores.editor.get()
        expect(frMessages.stickyPlaceholder).not.toBe(initialMessages.stickyPlaceholder)

        attachGate.release()
        expect(await startPromise).toBe('started')

        const afterAttach = worker.received.findLast((cmd) => cmd.type === 'set-placeholders')
        expect(afterAttach?.type).toBe('set-placeholders')
        if (afterAttach?.type === 'set-placeholders') {
          expect(afterAttach.placeholders).toEqual({
            stickyPlaceholder: frMessages.stickyPlaceholder,
            connectorLabelPlaceholder: frMessages.connectorLabelPlaceholder
          })
        }
        expect(editor.canvasRenderers[0]?.connectorLabelPlaceholder).toBe(
          frMessages.connectorLabelPlaceholder
        )

        // Switch locale again while active — must forward updated strings immediately.
        setLocale('es')
        await sleep(WORKER_TURN_MS)
        const esMessages = messageStores.editor.get()
        const afterEs = worker.received.findLast((cmd) => cmd.type === 'set-placeholders')
        expect(afterEs?.type).toBe('set-placeholders')
        if (afterEs?.type === 'set-placeholders') {
          expect(afterEs.placeholders).toEqual({
            stickyPlaceholder: esMessages.stickyPlaceholder,
            connectorLabelPlaceholder: esMessages.connectorLabelPlaceholder
          })
        }
        expect(editor.canvasRenderers[0]?.connectorLabelPlaceholder).toBe(
          esMessages.connectorLabelPlaceholder
        )
      } finally {
        manager.destroy()
        setLocale('en')
        await sleep(WORKER_TURN_MS)
      }
    })
  })
})
