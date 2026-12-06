import { describe, expect, test } from 'bun:test'

import { ref } from 'vue'

import { createEditor } from '@open-pencil/core'
import { sleep } from '@open-pencil/std/timing'

import { createCanvasSurfaceManager } from '#vue/canvas/surface/lifecycle'

import { createAutoBootWorker, createScriptedWorker, withDOMGlobals } from './scripted-worker'

/** Brief wait so queued worker microtasks flush cleanly. */
const TURN_MS = 10

describe('worker surface pool ref-counting and isolated surface errors', () => {
  test('ref-counts custom workerFactory pools and disposes the pool when the last surface detaches', async () => {
    await withDOMGlobals(async ({ createCanvas }) => {
      const editor = createEditor()
      const first = createCanvas()
      const second = createCanvas()
      let workerSpawns = 0
      const workers: Array<ReturnType<typeof createAutoBootWorker>> = []
      const customFactory = () => {
        workerSpawns++
        const next = createAutoBootWorker()
        workers.push(next)
        return next.endpoint
      }

      const managerA = createCanvasSurfaceManager({
        editor,
        canvasRef: ref<HTMLCanvasElement | null>(first.canvas),
        options: { layer: 'scene', workerFactory: customFactory },
        getCanvasKit: () => null,
        isDestroyed: () => false,
        shouldShowRulers: () => false
      })
      const managerB = createCanvasSurfaceManager({
        editor,
        canvasRef: ref<HTMLCanvasElement | null>(second.canvas),
        options: { layer: 'scene', workerFactory: customFactory },
        getCanvasKit: () => null,
        isDestroyed: () => false,
        shouldShowRulers: () => false
      })

      expect(await managerA.startWorker(first.canvas)).toBe('started')
      expect(await managerB.startWorker(second.canvas)).toBe('started')
      expect(workerSpawns).toBe(1)

      // Detaching one pane keeps the shared custom-factory worker alive for its sibling.
      managerA.destroy()
      expect(workers[0]?.isTerminated()).toBe(false)

      // Detaching the last pane disposes the pool and terminates the worker (releasing font replication).
      managerB.destroy()
      expect(workers[0]?.isTerminated()).toBe(true)

      // Mounting again with the same factory starts a fresh pool instead of reusing a disposed one.
      const third = createCanvas()
      const managerC = createCanvasSurfaceManager({
        editor,
        canvasRef: ref<HTMLCanvasElement | null>(third.canvas),
        options: { layer: 'scene', workerFactory: customFactory },
        getCanvasKit: () => null,
        isDestroyed: () => false,
        shouldShowRulers: () => false
      })
      expect(await managerC.startWorker(third.canvas)).toBe('started')
      expect(workerSpawns).toBe(2)
      managerC.destroy()
      expect(workers[1]?.isTerminated()).toBe(true)
    })
  })

  test('recovers only the failing surface on isolated surface-error without tearing down healthy sibling panes', async () => {
    await withDOMGlobals(async ({ createCanvas }) => {
      const editor = createEditor()
      const healthy = createCanvas()
      const failingAttach = createCanvas()
      const failingFresh = createCanvas()
      let attachCalls = 0
      const surfaceIds: string[] = []
      const worker = createScriptedWorker((command, send) => {
        if (command.type === 'bootstrap') {
          send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
        } else if (command.type === 'attach-surface') {
          attachCalls++
          surfaceIds.push(command.surfaceId)
          if (attachCalls === 2) {
            send({
              type: 'surface-error',
              requestId: command.requestId,
              surfaceId: command.surfaceId,
              error: 'Single surface WebGL2 context limit'
            })
            return
          }
          send({
            type: 'surface-ready',
            requestId: command.requestId,
            surfaceId: command.surfaceId,
            presentation: 'srgb'
          })
        } else if (command.type === 'restore-surface') {
          send({
            type: 'surface-error',
            requestId: command.requestId,
            surfaceId: command.surfaceId,
            error: 'Single surface restore failed'
          })
        }
      })
      const sharedFactory = () => worker.endpoint
      const healthyRecoveries: unknown[] = []
      const failingRecoveries: unknown[] = []

      const healthyManager = createCanvasSurfaceManager({
        editor,
        canvasRef: ref<HTMLCanvasElement | null>(healthy.canvas),
        options: {
          layer: 'scene',
          workerFactory: sharedFactory,
          onWorkerRecovery: (err) => healthyRecoveries.push(err)
        },
        getCanvasKit: () => null,
        isDestroyed: () => false,
        shouldShowRulers: () => false
      })
      const failingManager = createCanvasSurfaceManager({
        editor,
        canvasRef: ref<HTMLCanvasElement | null>(failingAttach.canvas),
        options: {
          layer: 'scene',
          workerFactory: sharedFactory,
          onWorkerRecovery: (err) => failingRecoveries.push(err)
        },
        getCanvasKit: () => null,
        isDestroyed: () => false,
        shouldShowRulers: () => false
      })

      try {
        expect(await healthyManager.startWorker(healthy.canvas)).toBe('started')
        expect(await failingManager.startWorker(failingAttach.canvas)).toBe('recovering')

        // Failing surface recovers alone; shared worker and healthy sibling pane stay alive.
        expect(failingRecoveries).toHaveLength(1)
        expect(healthyRecoveries).toHaveLength(0)
        expect(worker.isTerminated()).toBe(false)
        expect(healthyManager.isWorkerActive()).toBe(true)
        expect(editor.canvasRenderers).toHaveLength(1)

        // Replacement canvas for the failed pane falls back to main thread.
        failingManager.consumeRemount()
        expect(await failingManager.startWorker(failingFresh.canvas)).toBe('fallback')

        // Isolated restore-surface error on a third pane also leaves healthy sibling untouched.
        const restoring = createCanvas()
        const restoreRecoveries: unknown[] = []
        const restoringManager = createCanvasSurfaceManager({
          editor,
          canvasRef: ref<HTMLCanvasElement | null>(restoring.canvas),
          options: {
            layer: 'scene',
            workerFactory: sharedFactory,
            onWorkerRecovery: (err) => restoreRecoveries.push(err)
          },
          getCanvasKit: () => null,
          isDestroyed: () => false,
          shouldShowRulers: () => false
        })
        expect(await restoringManager.startWorker(restoring.canvas)).toBe('started')
        restoringManager.release()
        restoringManager.restore(restoring.canvas)
        await sleep(TURN_MS * 3)
        expect(restoreRecoveries).toHaveLength(1)
        expect(healthyRecoveries).toHaveLength(0)
        expect(worker.isTerminated()).toBe(false)
        expect(healthyManager.isWorkerActive()).toBe(true)
        restoringManager.destroy()
      } finally {
        failingManager.destroy()
        healthyManager.destroy()
      }
      expect(worker.isTerminated()).toBe(true)
    })
  })
})
