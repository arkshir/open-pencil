import { describe, expect, test } from 'bun:test'

import {
  createStructuredClonePortPair,
  makeTestPNG,
  readSurfaceRGBA
} from '#core-tests/helpers/canvas/worker-loopback'

import type { Surface } from '@open-pencil/canvaskit'
import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createSharedCanvasWorkerPool,
  createWorkerSceneController,
  type CanvasWorkerEndpoint,
  type WorkerCommand,
  type WorkerFrameAck,
  type WorkerSurfaceAllocator
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createDefaultEditorState, createEditor } from '#core/editor'
import { fontManager } from '#core/text/font/manager'

const ck = await getCanvasKit()

/** Polling slice while awaiting asynchronous loopback frames in tests. */
const POLL_MS = 5
/** Brief settle wait confirming an orphaned surface receives no frame ack after document disposal. */
const ORPHAN_SETTLE_MS = 25

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let tick = 0; tick <= 200; tick++) {
    if (predicate()) return
    await sleep(POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function createTrackingAllocator() {
  const allocatedSurfaces: Surface[] = []
  let contextReleases = 0

  const allocator: WorkerSurfaceAllocator = {
    create(canvasKit, request) {
      const surface = canvasKit.MakeSurface(
        Math.max(1, Math.round(request.width)),
        Math.max(1, Math.round(request.height))
      )
      if (!surface) return null
      allocatedSurfaces.push(surface)
      let released = false
      return {
        surface,
        glContext: null,
        presentation: 'srgb',
        sameContext: false,
        releaseContext() {
          if (released) return
          released = true
          contextReleases++
        }
      }
    }
  }

  return {
    allocator,
    allocatedSurfaces,
    getContextReleases: () => contextReleases
  }
}

function spyHostEndpoint(inner: CanvasWorkerEndpoint) {
  const commands: WorkerCommand[] = []
  const endpoint: CanvasWorkerEndpoint = {
    get onmessage() {
      return inner.onmessage
    },
    set onmessage(handler) {
      inner.onmessage = handler
    },
    get onmessageerror() {
      return inner.onmessageerror
    },
    set onmessageerror(handler) {
      inner.onmessageerror = handler
    },
    get onerror() {
      return inner.onerror
    },
    set onerror(handler) {
      inner.onerror = handler
    },
    postMessage(message: unknown, transfer?: Transferable[]) {
      const cmd = message as WorkerCommand
      commands.push(cmd)
      inner.postMessage(message, transfer)
    },
    start() {
      inner.start?.()
    },
    close() {
      inner.close?.()
    },
    terminate() {
      inner.terminate?.()
    }
  }
  return { endpoint, commands }
}

function buildTwoPageGraph(pngBytes: Uint8Array): {
  graph: SceneGraph
  page1Id: string
  page2Id: string
} {
  const graph = new SceneGraph()
  const page1 = graph.getPages()[0]
  const page2 = graph.addPage('Page 2')
  graph.images.set('shared-img', pngBytes)
  graph.createNode('RECTANGLE', page1.id, {
    x: 0,
    y: 0,
    width: 64,
    height: 64,
    fills: [colorToFill({ r: 0.9, g: 0.1, b: 0.1, a: 1 })]
  })
  graph.createNode('RECTANGLE', page2.id, {
    x: 0,
    y: 0,
    width: 64,
    height: 64,
    fills: [colorToFill({ r: 0.1, g: 0.2, b: 0.9, a: 1 })]
  })
  return { graph, page1Id: page1.id, page2Id: page2.id }
}

describe('shared page-scoped canvas worker pool', () => {
  test('multiplexes split panes and multiple editors on one worker with ref-counted document disposal', async () => {
    const pair = createStructuredClonePortPair()
    const spied = spyHostEndpoint(pair.hostEndpoint)
    const tracker = createTrackingAllocator()
    let workerSpawns = 0
    let canvasKitLoads = 0
    let acquiredProviders = 0
    const origAcquire = fontManager.acquireProvider.bind(fontManager)
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: tracker.allocator,
      loadCanvasKit: async () => {
        canvasKitLoads++
        await sleep(POLL_MS)
        return ck
      }
    })

    const pool = createSharedCanvasWorkerPool({
      workerFactory: () => {
        workerSpawns++
        return spied.endpoint
      },
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })

    const { graph: graph1, page1Id, page2Id } = buildTwoPageGraph(makeTestPNG(ck))
    const editor1 = createEditor({ graph: graph1 })
    const editor2 = createEditor()
    const editor2Page = editor2.graph.getPages()[0]
    editor2.graph.createNode('RECTANGLE', editor2Page.id, {
      x: 0,
      y: 0,
      width: 64,
      height: 64,
      fills: [colorToFill({ r: 0.1, g: 0.8, b: 0.2, a: 1 })]
    })

    // Pane B views Page 2 with independent pan & zoom while sharing editor1's graph.
    const paneBState = createDefaultEditorState(page2Id)
    paneBState.panX = 8
    paneBState.panY = 4
    paneBState.zoom = 1.5

    const abortOne = new AbortController()
    try {
      fontManager.acquireProvider = (canvasKit) => {
        acquiredProviders++
        return origAcquire(canvasKit)
      }

      // Concurrent bootstraps share one worker; aborting one caller leaves the other healthy.
      const abortedBoot = pool.bootstrap(abortOne.signal)
      const sharedBootA = pool.bootstrap()
      const sharedBootB = pool.bootstrap()
      abortOne.abort(new Error('pane closed during boot'))

      await expect(abortedBoot).rejects.toThrow('pane closed during boot')
      await Promise.all([sharedBootA, sharedBootB])
      expect(workerSpawns).toBe(1)
      expect(canvasKitLoads).toBe(1)

      const leaseA = pool.acquireDocument(editor1)
      const leaseB = pool.acquireDocument(editor1)
      const leaseTab2 = pool.acquireDocument(editor2)
      expect(leaseA.documentId).toBe(leaseB.documentId)
      expect(leaseTab2.documentId).not.toBe(leaseA.documentId)
      expect(pool.getDocumentRefCount(editor1)).toBe(2)
      expect(pool.getDocumentRefCount(editor2)).toBe(1)
      expect(pool.getActiveDocumentCount()).toBe(2)

      const controllerA = createWorkerSceneController({
        host: leaseA.host,
        editor: editor1,
        documentId: leaseA.documentId,
        documentSync: leaseA.sync,
        surfaceId: 'pane-a',
        shouldShowRulers: () => false,
        ensureLocalRenderer: false
      })
      const controllerB = createWorkerSceneController({
        host: leaseB.host,
        editor: editor1,
        documentId: leaseB.documentId,
        documentSync: leaseB.sync,
        surfaceId: 'pane-b',
        getRenderState: () => paneBState,
        shouldShowRulers: () => false,
        ensureLocalRenderer: false
      })
      const controllerTab2 = createWorkerSceneController({
        host: leaseTab2.host,
        editor: editor2,
        documentId: leaseTab2.documentId,
        documentSync: leaseTab2.sync,
        surfaceId: 'tab-2',
        shouldShowRulers: () => false,
        ensureLocalRenderer: false
      })

      controllerA.syncInitialDocument()
      controllerB.syncInitialDocument()
      const doc1SyncsAfterInit = spied.commands.filter(
        (cmd) => cmd.type === 'set-document' && cmd.documentId === leaseA.documentId
      )
      expect(doc1SyncsAfterInit).toHaveLength(1)

      await Promise.all([
        controllerA.attach({
          canvas: null,
          width: 64,
          height: 64,
          dpr: 1,
          documentColorSpace: 'srgb',
          wideGamutDisplay: false
        }),
        controllerB.attach({
          canvas: null,
          width: 64,
          height: 64,
          dpr: 1,
          documentColorSpace: 'srgb',
          wideGamutDisplay: false
        }),
        controllerTab2.attach({
          canvas: null,
          width: 64,
          height: 64,
          dpr: 1,
          documentColorSpace: 'srgb',
          wideGamutDisplay: false
        })
      ])
      expect(acquiredProviders).toBe(3)
      // All 3 surfaces live inside the one shared worker with one CanvasKit instance.
      expect(workerSpawns).toBe(1)
      expect(canvasKitLoads).toBe(1)

      controllerA.sendFrame(64, 64, 1)
      controllerB.sendFrame(64, 64, 1)
      controllerTab2.sendFrame(64, 64, 1)

      await waitFor(
        () =>
          controllerA.remoteRenderer.tiledSceneCovered &&
          controllerB.remoteRenderer.tiledSceneCovered &&
          controllerTab2.remoteRenderer.tiledSceneCovered,
        'all three surfaces settled'
      )

      // Pane A drew Page 1 (red), Pane B drew Page 2 (blue) from the same mirrored SceneGraph.
      const pixelsA = readSurfaceRGBA(
        ck,
        expectDefined(tracker.allocatedSurfaces[0], 'paneA'),
        64,
        64
      )
      const pixelsB = readSurfaceRGBA(
        ck,
        expectDefined(tracker.allocatedSurfaces[1], 'paneB'),
        64,
        64
      )
      expect(pixelsA[0]).toBeGreaterThan(200)
      expect(pixelsA[2]).toBeLessThan(60)
      // Pane B shifted panX=8, panY=4 so pixel (12, 12) lies inside the blue rect.
      const offsetB = (12 * 64 + 12) * 4
      expect(pixelsB[offsetB + 2]).toBeGreaterThan(200)
      expect(pixelsB[offsetB]).toBeLessThan(60)

      // An edit synced across both panes posts only ONE set-document at a monotonic revision.
      const countBeforeEdit = spied.commands.filter(
        (cmd) => cmd.type === 'set-document' && cmd.documentId === leaseA.documentId
      ).length
      editor1.createShape('RECTANGLE', 2, 2, 10, 10)
      editor1.state.sceneVersion++
      paneBState.sceneVersion = editor1.state.sceneVersion
      controllerA.sendFrame(64, 64, 1)
      controllerB.sendFrame(64, 64, 1)
      const doc1SyncsAfterEdit = spied.commands.filter(
        (cmd) => cmd.type === 'set-document' && cmd.documentId === leaseA.documentId
      )
      expect(doc1SyncsAfterEdit).toHaveLength(countBeforeEdit + 1)
      expect(controllerA.remoteRenderer.latestSentRevision).toBe(2)
      expect(controllerB.remoteRenderer.latestSentRevision).toBe(2)

      // graph:replaced fires once for the shared Editor instead of once per pane.
      const replacement = new SceneGraph()
      const replacedPage = replacement.getPages()[0]
      replacement.createNode('RECTANGLE', replacedPage.id, {
        x: 0,
        y: 0,
        width: 64,
        height: 64,
        fills: [colorToFill({ r: 0.9, g: 0.8, b: 0.1, a: 1 })]
      })
      editor1.replaceGraph(replacement)
      paneBState.currentPageId = replacedPage.id
      const doc1SyncsAfterReplace = spied.commands.filter(
        (cmd) => cmd.type === 'set-document' && cmd.documentId === leaseA.documentId
      )
      expect(doc1SyncsAfterReplace).toHaveLength(countBeforeEdit + 2)
      expect(controllerB.remoteRenderer.latestSentRevision).toBe(3)

      // Closing Pane A releases its context immediately without disposing the shared document.
      const sharedDocId = leaseA.documentId
      controllerA.dispose()
      leaseA.release()
      await waitFor(() => tracker.getContextReleases() === 1, 'pane-a context released')
      expect(pool.getDocumentRefCount(editor1)).toBe(1)
      expect(
        spied.commands.some(
          (cmd) => cmd.type === 'dispose-document' && cmd.documentId === sharedDocId
        )
      ).toBe(false)

      // Pane B still renders the shared replacement graph cleanly (yellow rect).
      controllerB.sendFrame(64, 64, 1)
      const replacedRev = controllerB.remoteRenderer.latestSentRevision
      await waitFor(
        () =>
          controllerB.remoteRenderer.ackedRevision >= replacedRev &&
          controllerB.remoteRenderer.tiledSceneCovered,
        'pane-b settled after pane-a closed'
      )
      const replacedPixelsB = readSurfaceRGBA(
        ck,
        expectDefined(tracker.allocatedSurfaces[1], 'paneB after replace'),
        64,
        64
      )
      expect(replacedPixelsB[offsetB]).toBeGreaterThan(200)
      expect(replacedPixelsB[offsetB + 1]).toBeGreaterThan(180)
      expect(replacedPixelsB[offsetB + 2]).toBeLessThan(60)

      // Closing Pane B (last surface for editor1) releases its context AND disposes doc1.
      controllerB.dispose()
      leaseB.release()
      // Double release is idempotent.
      leaseB.release()
      await waitFor(() => tracker.getContextReleases() === 2, 'pane-b context released')
      expect(pool.getDocumentRefCount(editor1)).toBe(0)
      expect(pool.getActiveDocumentCount()).toBe(1)
      expect(
        spied.commands.filter(
          (cmd) => cmd.type === 'dispose-document' && cmd.documentId === sharedDocId
        )
      ).toHaveLength(1)

      // Verify runtime actually disposed doc1: a new surface referencing sharedDocId emits no ack.
      const orphanAcks: WorkerFrameAck[] = []
      const stopOrphan = leaseTab2.host.onSurfaceEvent('orphan-surface', {
        onFrameAck: (ack) => orphanAcks.push(ack)
      })
      await leaseTab2.host.attachSurface({
        surfaceId: 'orphan-surface',
        documentId: sharedDocId,
        canvas: null,
        width: 32,
        height: 32,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
      leaseTab2.host.render({
        surfaceId: 'orphan-surface',
        documentRevision: 1,
        frameSequence: 1,
        state: {
          currentPageId: page1Id,
          documentKind: 'design',
          view: { id: 'edit' },
          panX: 0,
          panY: 0,
          zoom: 1,
          pageColor: { r: 1, g: 1, b: 1, a: 1 },
          navigation: { phase: 'idle', generation: 0, lastInputAt: 0 },
          renderVersion: 1,
          sceneVersion: 1,
          canvasVersion: 1,
          focusedSlideId: null,
          editingTextId: null,
          rotationPreview: null,
          interactive: false,
          showRulers: false,
          readOnly: false,
          layerEdits: 'all',
          pathEdits: 'all',
          viewportWidth: 32,
          viewportHeight: 32,
          dpr: 1
        }
      })
      await sleep(ORPHAN_SETTLE_MS)
      expect(orphanAcks).toHaveLength(0)
      stopOrphan()
      leaseTab2.host.detachSurface('orphan-surface')

      // Tab 2's separate document mirror remains alive and unaffected.
      editor2.state.panX = 5
      editor2.state.renderVersion++
      controllerTab2.sendFrame(64, 64, 1)
      await waitFor(
        () =>
          controllerTab2.remoteRenderer.ackedFrameSequence === 2 &&
          controllerTab2.remoteRenderer.tiledSceneCovered,
        'tab-2 continues rendering after doc-1 disposed'
      )

      controllerTab2.dispose()
      leaseTab2.release()
      expect(pool.getActiveDocumentCount()).toBe(0)
    } finally {
      fontManager.acquireProvider = origAcquire
      pool.dispose()
      runtime.dispose()
    }
  })

  test('defers runtime document disposal until the last surface referencing documentId detaches', async () => {
    const pair = createStructuredClonePortPair()
    const tracker = createTrackingAllocator()
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: tracker.allocator,
      loadCanvasKit: () => Promise.resolve(ck)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const editor = createEditor()
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'shared-doc',
      surfaceId: 'still-open',
      ownsDocument: false,
      shouldShowRulers: () => false,
      ensureLocalRenderer: false
    })

    try {
      await host.bootstrap()
      controller.syncInitialDocument()
      await controller.attach({
        canvas: null,
        width: 48,
        height: 48,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })

      // Out-of-order dispose-document arrives while 'still-open' is still attached.
      host.disposeDocument('shared-doc')
      controller.sendFrame(48, 48, 1)
      await waitFor(
        () => controller.remoteRenderer.tiledSceneCovered,
        'active surface still draws despite early dispose-document'
      )

      // Detaching the last surface triggers the deferred document disposal.
      controller.dispose()
      await waitFor(() => tracker.getContextReleases() === 1, 'surface detached')

      const lateAcks: WorkerFrameAck[] = []
      host.onSurfaceEvent('late-surface', { onFrameAck: (ack) => lateAcks.push(ack) })
      await host.attachSurface({
        surfaceId: 'late-surface',
        documentId: 'shared-doc',
        canvas: null,
        width: 32,
        height: 32,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
      host.render({
        surfaceId: 'late-surface',
        documentRevision: 1,
        frameSequence: 1,
        state: {
          currentPageId: editor.state.currentPageId,
          documentKind: 'design',
          view: { id: 'edit' },
          panX: 0,
          panY: 0,
          zoom: 1,
          pageColor: { r: 1, g: 1, b: 1, a: 1 },
          navigation: { phase: 'idle', generation: 0, lastInputAt: 0 },
          renderVersion: 1,
          sceneVersion: 1,
          canvasVersion: 1,
          focusedSlideId: null,
          editingTextId: null,
          rotationPreview: null,
          interactive: false,
          showRulers: false,
          readOnly: false,
          layerEdits: 'all',
          pathEdits: 'all',
          viewportWidth: 32,
          viewportHeight: 32,
          dpr: 1
        }
      })
      await sleep(ORPHAN_SETTLE_MS)
      expect(lateAcks).toHaveLength(0)
    } finally {
      host.dispose()
      runtime.dispose()
    }
  })
})
