import { describe, expect, test } from 'bun:test'

import { noop } from 'es-toolkit'
import { effectScope, nextTick, ref, type Ref } from 'vue'

import type { CanvasKit } from '@open-pencil/canvaskit'
import { createEditor, type Editor } from '@open-pencil/core'
import type { CanvasWorkerFactory } from '@open-pencil/core/canvas/worker'
import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { sleep } from '@open-pencil/std/timing'

import { useCanvasKitLoader } from '#vue/canvas/surface/kit-loader'
import {
  createCanvasSurfaceManager,
  useCanvasSurfaceLifecycle
} from '#vue/canvas/surface/lifecycle'

import { createAutoBootWorker, withDOMGlobals } from './scripted-worker'

const realCk = await getCanvasKit()

/** Brief wait so queued worker microtasks and Vue watchers flush cleanly. */
const TURN_MS = 10

describe('worker surface visibility memory and deviceMemory propagation', () => {
  test('forwards deviceMemory below 8 GB, omits at/above cap or invalid values, and syncs visibility changes including mid-attach transitions', async () => {
    await withDOMGlobals(async ({ createCanvas, setVisibility, setDeviceMemory }) => {
      for (const [raw, expected] of [
        [4, 4 * 1024 ** 3],
        [2, 2 * 1024 ** 3],
        [8, undefined],
        [16, undefined],
        [0, undefined],
        [Number.NaN, undefined],
        [undefined, undefined]
      ] as const) {
        setDeviceMemory(raw)
        const editor = createEditor()
        const { canvas } = createCanvas()
        const worker = createAutoBootWorker()
        const manager = createCanvasSurfaceManager({
          editor,
          canvasRef: ref<HTMLCanvasElement | null>(canvas),
          options: { layer: 'scene', workerFactory: () => worker.endpoint },
          getCanvasKit: () => null,
          isDestroyed: () => false,
          shouldShowRulers: () => false
        })
        await manager.startWorker(canvas)
        const attach = worker.received.find((cmd) => cmd.type === 'attach-surface')
        expect(attach?.type === 'attach-surface' ? attach.memory : null).toEqual({
          deviceBytes: expected,
          hidden: false
        })
        manager.destroy()
      }

      // Visibility change WHILE attach-surface is in flight flushes once surface-ready arrives.
      setDeviceMemory(4)
      setVisibility('visible')
      const editor = createEditor()
      const ref1 = ref<HTMLCanvasElement | null>(createCanvas().canvas)
      const ref2 = ref<HTMLCanvasElement | null>(createCanvas().canvas)
      let releasePane1Attach: () => void = noop
      const surfaceIds: string[] = []
      const worker = createAutoBootWorker({
        onAttach: (id) => surfaceIds.push(id),
        holdFirstAttach: (release) => {
          releasePane1Attach = release
        }
      })

      let workerSpawns = 0
      const sharedFactory = () => {
        workerSpawns++
        return worker.endpoint
      }

      const scope = effectScope()
      scope.run(() => {
        for (const canvasRef of [ref1, ref2]) {
          const lifecycle = { destroyed: false }
          const surface = createCanvasSurfaceManager({
            editor,
            canvasRef,
            options: { layer: 'scene', workerFactory: sharedFactory },
            getCanvasKit: () => null,
            isDestroyed: () => lifecycle.destroyed,
            shouldShowRulers: () => false
          })
          useCanvasSurfaceLifecycle({
            canvasRef,
            surface,
            lifecycle,
            setCanvasKit: noop,
            getCanvasKitValue: () => null
          })
        }
      })

      await sleep(TURN_MS)
      expect(workerSpawns).toBe(1)
      expect(surfaceIds).toHaveLength(2)

      const lastMemory = (id: string) =>
        worker.received.findLast((cmd) => cmd.type === 'set-tile-memory' && cmd.surfaceId === id)

      setVisibility('hidden')
      await nextTick()
      await sleep(TURN_MS)
      releasePane1Attach()
      await sleep(TURN_MS)
      for (const id of surfaceIds) {
        expect(lastMemory(id)).toEqual({
          type: 'set-tile-memory',
          surfaceId: id,
          memory: { deviceBytes: 4 * 1024 ** 3, hidden: true }
        })
      }

      setVisibility('visible')
      await nextTick()
      await sleep(TURN_MS)
      for (const id of surfaceIds) {
        expect(lastMemory(id)).toEqual({
          type: 'set-tile-memory',
          surfaceId: id,
          memory: { deviceBytes: 4 * 1024 ** 3, hidden: false }
        })
      }

      scope.stop()
    })
  })
})

function mountLoaderSurface(params: {
  editor: Editor
  canvasRef: Ref<HTMLCanvasElement | null>
  workerFactory: CanvasWorkerFactory
  worker?: 'auto' | 'always'
  onWorkerRecovery?: (error: unknown) => unknown
  onFailed: (error: unknown) => void
  onReady?: () => void
  onCanvasKit?: (ck: CanvasKit | null) => void
  createSurface?: (canvas: HTMLCanvasElement) => boolean
}) {
  const lifecycle = { destroyed: false }
  let ckValue: CanvasKit | null = null
  const surface = createCanvasSurfaceManager({
    editor: params.editor,
    canvasRef: params.canvasRef,
    options: {
      layer: 'scene',
      worker: params.worker,
      workerFactory: params.workerFactory,
      onWorkerRecovery: params.onWorkerRecovery,
      onFailed: params.onFailed
    },
    getCanvasKit: () => ckValue,
    isDestroyed: () => lifecycle.destroyed,
    shouldShowRulers: () => false
  })
  useCanvasKitLoader({
    canvasRef: params.canvasRef,
    lifecycle,
    setCanvasKit: (value) => {
      ckValue = value
      params.onCanvasKit?.(value)
    },
    startWorker: surface.startWorker,
    shouldReinitOnCanvasSwap: surface.isAwaitingRemount,
    onCanvasSwapReinit: surface.consumeRemount,
    createSurface: params.createSurface ?? (() => false),
    loadFonts: () => Promise.resolve(),
    renderNow: noop,
    onReady: params.onReady,
    onFailed: params.onFailed
  })
}

describe('post-transfer failure and mid-session worker crash recovery', () => {
  test('recovers onto main-thread renderer via keyed canvas swap on post-transfer surface-error, even under worker: always', async () => {
    await withDOMGlobals(async ({ createCanvas }) => {
      const editor = createEditor()
      const first = createCanvas()
      const replacement = createCanvas()
      const canvasRef = ref<HTMLCanvasElement | null>(first.canvas)
      let workerSpawns = 0
      const worker = createAutoBootWorker({ attachError: 'Offscreen WebGL2 failed' })
      const recoveries: unknown[] = []
      const failures: unknown[] = []
      const mainThreadCanvases: HTMLCanvasElement[] = []
      let readyCount = 0
      const loadedKits: Array<CanvasKit | null> = []

      const scope = effectScope()
      scope.run(() => {
        mountLoaderSurface({
          editor,
          canvasRef,
          worker: 'always',
          workerFactory: () => {
            workerSpawns++
            return worker.endpoint
          },
          onWorkerRecovery: (error) => {
            recoveries.push(error)
            canvasRef.value = replacement.canvas
          },
          onFailed: (error) => failures.push(error),
          onReady: () => {
            readyCount++
          },
          onCanvasKit: (value) => {
            loadedKits.push(value)
          },
          createSurface: (canvas) => {
            mainThreadCanvases.push(canvas)
            canvas.dataset.ready = '1'
            return true
          }
        })
      })

      await sleep(TURN_MS * 4)
      await nextTick()
      await sleep(TURN_MS * 4)

      expect(workerSpawns).toBe(1)
      expect(worker.isTerminated()).toBe(true)
      expect(first.transferCount()).toBe(1)
      expect(first.canvas.dataset.surfaceError).toBe('webgl')
      expect(recoveries).toHaveLength(1)
      expect(failures).toHaveLength(0)
      expect(replacement.transferCount()).toBe(0)
      expect(replacement.canvas.dataset.renderThread).toBe('main')
      expect(replacement.canvas.dataset.ready).toBe('1')
      expect(mainThreadCanvases).toEqual([replacement.canvas])
      expect(readyCount).toBe(1)
      expect(loadedKits).toEqual([realCk])
      expect(editor.canvasRenderers).toHaveLength(0)
      scope.stop()
    })
  })

  test('invokes onFailed cleanly when host cannot remount (omitted or returning false)', async () => {
    await withDOMGlobals(async ({ createCanvas }) => {
      for (const declineRemount of [false, true]) {
        const editor = createEditor()
        const { canvas } = createCanvas()
        const canvasRef = ref<HTMLCanvasElement | null>(canvas)
        const worker = createAutoBootWorker({ attachError: 'No WebGL2 context' })
        const failures: unknown[] = []
        const scope = effectScope()
        scope.run(() => {
          mountLoaderSurface({
            editor,
            canvasRef,
            workerFactory: () => worker.endpoint,
            onWorkerRecovery: declineRemount ? () => false : undefined,
            onFailed: (error) => failures.push(error)
          })
        })

        await sleep(TURN_MS * 3)
        expect(worker.isTerminated()).toBe(true)
        expect(failures).toHaveLength(1)
        expect(canvas.dataset.ready).toBeUndefined()
        expect(canvas.dataset.surfaceError).toBe('webgl')
        scope.stop()
      }
    })
  })

  test('terminates shared worker on mid-session crash and recovers all split panes onto main thread', async () => {
    await withDOMGlobals(async ({ createCanvas }) => {
      for (const crashKind of ['error', 'messageerror', 'unscoped-worker-error'] as const) {
        const editor = createEditor()
        const pane1 = createCanvas()
        const pane2 = createCanvas()
        const pane1Fresh = createCanvas()
        const pane2Fresh = createCanvas()
        const pane3Later = createCanvas()
        const ref1 = ref<HTMLCanvasElement | null>(pane1.canvas)
        const ref2 = ref<HTMLCanvasElement | null>(pane2.canvas)
        const surfaceIds: string[] = []
        let workerSpawns = 0

        const worker = createAutoBootWorker({ onAttach: (id) => surfaceIds.push(id) })
        const sharedFactory = () => {
          workerSpawns++
          return worker.endpoint
        }

        const recoveredCanvases: HTMLCanvasElement[] = []
        const mainThreadCanvases: HTMLCanvasElement[] = []
        const failures: unknown[] = []

        const scope = effectScope()
        scope.run(() => {
          for (const [canvasRef, fresh] of [
            [ref1, pane1Fresh.canvas],
            [ref2, pane2Fresh.canvas]
          ] as const) {
            mountLoaderSurface({
              editor,
              canvasRef,
              workerFactory: sharedFactory,
              onWorkerRecovery: () => {
                recoveredCanvases.push(fresh)
                canvasRef.value = fresh
              },
              onFailed: (err) => failures.push(err),
              createSurface: (canvas) => {
                mainThreadCanvases.push(canvas)
                canvas.dataset.ready = '1'
                return true
              }
            })
          }
        })

        await sleep(TURN_MS * 3)
        expect(workerSpawns).toBe(1)
        expect(surfaceIds).toHaveLength(2)
        expect(editor.canvasRenderers).toHaveLength(2)

        if (crashKind === 'error') {
          worker.crash('unexpected worker crash')
        } else if (crashKind === 'messageerror') {
          worker.messageError()
        } else {
          worker.send({
            type: 'worker-error',
            error: 'Fatal render worker failure'
          })
        }

        await sleep(TURN_MS * 4)
        await nextTick()
        await sleep(TURN_MS * 4)

        expect(worker.isTerminated()).toBe(true)
        expect(editor.canvasRenderers).toHaveLength(0)
        expect(failures).toHaveLength(0)
        expect(recoveredCanvases).toHaveLength(2)
        expect(mainThreadCanvases).toHaveLength(2)
        expect(mainThreadCanvases).toContain(pane1Fresh.canvas)
        expect(mainThreadCanvases).toContain(pane2Fresh.canvas)
        expect(pane1Fresh.transferCount()).toBe(0)
        expect(pane2Fresh.transferCount()).toBe(0)
        expect(pane1Fresh.canvas.dataset.renderThread).toBe('main')
        expect(pane2Fresh.canvas.dataset.renderThread).toBe('main')

        // Any subsequent pane on the failed pool skips worker transfer immediately.
        const pane3Ref = ref<HTMLCanvasElement | null>(pane3Later.canvas)
        const pane3Manager = createCanvasSurfaceManager({
          editor,
          canvasRef: pane3Ref,
          options: { layer: 'scene', workerFactory: sharedFactory },
          getCanvasKit: () => null,
          isDestroyed: () => false,
          shouldShowRulers: () => false
        })
        expect(await pane3Manager.startWorker(pane3Later.canvas)).toBe('fallback')
        expect(pane3Later.transferCount()).toBe(0)
        expect(workerSpawns).toBe(1)
        pane3Manager.destroy()

        scope.stop()
      }
    })
  })

  test('triggers recovery on post-transfer KeepAlive restore-surface failure and ignores resize while awaiting remount', async () => {
    await withDOMGlobals(async ({ createCanvas }) => {
      const editor = createEditor()
      const first = createCanvas()
      const fresh = createCanvas()
      const canvasRef = ref<HTMLCanvasElement | null>(first.canvas)
      const worker = createAutoBootWorker({ restoreError: 'WebGL2 exhausted on restore' })
      const recoveries: unknown[] = []
      const manager = createCanvasSurfaceManager({
        editor,
        canvasRef,
        options: {
          layer: 'scene',
          workerFactory: () => worker.endpoint,
          onWorkerRecovery: (err) => {
            recoveries.push(err)
          }
        },
        getCanvasKit: () => realCk,
        isDestroyed: () => false,
        shouldShowRulers: () => false
      })

      expect(await manager.startWorker(first.canvas)).toBe('started')
      manager.release()
      manager.restore(first.canvas)
      await sleep(TURN_MS * 3)

      expect(worker.isTerminated()).toBe(true)
      expect(recoveries).toHaveLength(1)
      expect(manager.isAwaitingRemount()).toBe(true)
      // Queued resize while awaiting remount must not attempt to draw onto the dead transferred canvas.
      const commandsBeforeResize = worker.received.length
      manager.resizeCanvas(first.canvas)
      expect(worker.received.length).toBe(commandsBeforeResize)
      expect(manager.getRenderer()).toBeNull()

      // Consuming remount allows the replacement canvas to fall straight back to main thread.
      manager.consumeRemount()
      expect(manager.isAwaitingRemount()).toBe(false)
      expect(await manager.startWorker(fresh.canvas)).toBe('fallback')
      expect(fresh.transferCount()).toBe(0)
      manager.destroy()
    })
  })
})
