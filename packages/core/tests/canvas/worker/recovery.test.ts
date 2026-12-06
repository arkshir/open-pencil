import { describe, expect, test } from 'bun:test'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair
} from '#core-tests/helpers/canvas/worker-loopback'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { SECOND_MS, sleep } from '@open-pencil/std/timing'

import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createSharedCanvasWorkerPool,
  createWorkerSceneController
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'
import { subscribeNavigationTrace, type NavigationTraceEvent } from '#core/profiler'

const ck = await getCanvasKit()

/** Polling slice while awaiting asynchronous loopback frames in tests. */
const POLL_MS = 5

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let tick = 0; tick <= 200; tick++) {
    if (predicate()) return
    await sleep(POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

describe('worker tile memory policy and crash termination', () => {
  test('shrinks worker tile cache to one viewport when hidden and restores full budget when visible', async () => {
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

    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    // Six non-empty rectangles in widely separated 512×512 tiles (each tile is 1 MiB).
    const tileOffsets = [0, 2048, 4096, 6144, 8192, 10240]
    for (const x of tileOffsets) {
      graph.createNode('RECTANGLE', page.id, {
        x: x + 16,
        y: 16,
        width: 120,
        height: 120,
        fills: [colorToFill({ r: 0.2, g: 0.5, b: 0.9, a: 1 })]
      })
    }
    const editor = createEditor({ graph })
    const traces: NavigationTraceEvent[] = []
    const stopTraces = subscribeNavigationTrace((event) => {
      if (event.name === 'render:end' && event.detail.layer === 'tiled-scheduler') {
        traces.push(event)
      }
    })
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-memory',
      surfaceId: 'surface-memory',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false
    })

    // A 256×256 viewport at dpr=1 has viewportTileBytes = (1+1)*(1+1)*1 MiB = 4 MiB.
    const oneViewportBytes = 4 * 1024 * 1024
    const deviceBytes = 4 * 1024 ** 3
    let seq = 0

    async function renderAt(panX: number) {
      editor.state.panX = panX
      editor.state.renderVersion++
      seq++
      controller.sendFrame(256, 256, 1)
      const targetSeq = seq
      await waitFor(
        () =>
          controller.remoteRenderer.ackedFrameSequence >= targetSeq &&
          controller.remoteRenderer.tiledSceneCovered,
        `frame at panX=${panX}`
      )
    }

    const totalCompleted = (slice: readonly NavigationTraceEvent[]) =>
      slice.reduce(
        (sum, ev) =>
          sum +
          Number(ev.detail.mandatoryCompleted ?? 0) +
          Number(ev.detail.interruptibleCompleted ?? 0),
        0
      )

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      await controller.attach({
        canvas: null,
        width: 256,
        height: 256,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false,
        memory: { deviceBytes, hidden: false }
      })

      // Visit all 6 separated tiles while visible -> cache holds more than one viewport (> 4 MiB).
      for (const x of tileOffsets) await renderAt(-x)
      expect(Number(traces.at(-1)?.detail.tileCacheBytes ?? 0)).toBeGreaterThan(oneViewportBytes)

      // Hide tab -> budget immediately shrinks to one viewport (4 MiB), evicting old tiles.
      controller.setTileMemory({ deviceBytes, hidden: true })
      await renderAt(-10240)
      expect(Number(traces.at(-1)?.detail.tileCacheBytes ?? 0)).toBeLessThanOrEqual(
        oneViewportBytes
      )

      // Panning back to the first tile re-rasterizes it because it was evicted while hidden.
      const beforeReturn = traces.length
      await renderAt(0)
      expect(totalCompleted(traces.slice(beforeReturn))).toBeGreaterThan(0)
      expect(Number(traces.at(-1)?.detail.tileCacheBytes ?? 0)).toBeLessThanOrEqual(
        oneViewportBytes
      )

      // Restore visibility -> budget expands back above one viewport so all 6 tiles stay cached.
      controller.setTileMemory({ deviceBytes, hidden: false })
      for (const x of tileOffsets) await renderAt(-x)
      expect(Number(traces.at(-1)?.detail.tileCacheBytes ?? 0)).toBeGreaterThan(oneViewportBytes)

      const beforeHit = traces.length
      await renderAt(0)
      expect(totalCompleted(traces.slice(beforeHit))).toBe(0)
    } finally {
      stopTraces()
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  })

  test('terminates crashed endpoint immediately on error or messageerror and fails the shared pool once', async () => {
    for (const kind of ['error', 'messageerror'] as const) {
      const pair = createStructuredClonePortPair()
      const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
        surfaceAllocator: createHeadlessWorkerSurfaceAllocator().allocator,
        loadCanvasKit: () => Promise.resolve(ck)
      })
      const pool = createSharedCanvasWorkerPool({
        workerFactory: () => pair.hostEndpoint,
        assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
      })
      const editor = createEditor()
      const failuresA: Error[] = []
      const failuresB: Error[] = []
      pool.onFailure((err) => failuresA.push(err))
      pool.onFailure((err) => failuresB.push(err))

      try {
        await pool.bootstrap()
        const lease = pool.acquireDocument(editor)
        expect(pool.isFailed()).toBe(false)

        if (kind === 'error') {
          pair.injectWorkerError('worker segfault')
        } else {
          queueMicrotask(() => {
            pair.hostEndpoint.onmessageerror?.(new MessageEvent<unknown>('messageerror'))
          })
        }

        await waitFor(() => pool.isFailed(), `pool failed on ${kind}`)
        expect(pair.isTerminated()).toBe(true)
        expect(failuresA).toHaveLength(1)
        expect(failuresB).toHaveLength(1)
        expect(pool.getActiveDocumentCount()).toBe(0)
        lease.release()
        await expect(pool.bootstrap()).rejects.toThrow()
      } finally {
        pool.dispose()
        runtime.dispose()
      }
    }

    // Standalone CanvasWorkerHost also terminates immediately on onerror without a pool wrapper.
    const pair = createStructuredClonePortPair()
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const errors: Error[] = []
    host.onWorkerError((err) => errors.push(err))
    try {
      const boot = host.bootstrap()
      pair.injectWorkerError('fatal boot crash')
      await expect(boot).rejects.toThrow('fatal boot crash')
      expect(pair.isTerminated()).toBe(true)
      expect(errors).toHaveLength(1)
    } finally {
      host.dispose()
    }
  })

  test('applies bounded exponential retry backoff after shared pool failure before allowing new worker mounts', async () => {
    let clockMs = 1_000
    let spawns = 0
    const runtimes: Array<{ dispose(): void }> = []
    const pool = createSharedCanvasWorkerPool({
      now: () => clockMs,
      backoff: { baseMs: SECOND_MS, capMs: 2 * SECOND_MS, jitter: false },
      workerFactory: () => {
        spawns++
        const pair = createStructuredClonePortPair()
        runtimes.push(
          createCanvasWorkerRuntime(pair.workerEndpoint, {
            surfaceAllocator: createHeadlessWorkerSurfaceAllocator().allocator,
            loadCanvasKit: () => Promise.resolve(ck)
          })
        )
        return pair.hostEndpoint
      },
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })

    try {
      await pool.bootstrap()
      expect(spawns).toBe(1)

      // First failure enters 1s cooldown (attempt 0).
      pool.fail(new Error('first crash'))
      expect(pool.isFailed()).toBe(true)
      expect(pool.getFailure()?.message).toBe('first crash')
      clockMs += SECOND_MS - 1
      expect(pool.isFailed()).toBe(true)
      await expect(pool.bootstrap()).rejects.toThrow('first crash')

      // Once cooldown expires, a newly mounted surface can bootstrap a fresh worker.
      clockMs += 1
      expect(pool.isFailed()).toBe(false)
      expect(pool.getFailure()).toBeNull()
      await pool.bootstrap()
      expect(spawns).toBe(2)

      // Second quick failure escalates to 2s cooldown (attempt 1, capped at 2s).
      pool.fail(new Error('second crash'))
      expect(pool.isFailed()).toBe(true)
      clockMs += SECOND_MS
      expect(pool.isFailed()).toBe(true)
      clockMs += SECOND_MS
      expect(pool.isFailed()).toBe(false)
      await pool.bootstrap()
      expect(spawns).toBe(3)
    } finally {
      pool.dispose()
      for (const runtime of runtimes) runtime.dispose()
    }
  })
})
