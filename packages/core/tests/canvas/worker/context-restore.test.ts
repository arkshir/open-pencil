import { describe, expect, test } from 'bun:test'

import {
  createCanvasTransferPortPair,
  EventfulOffscreenCanvas
} from '#core-tests/helpers/canvas/context-port'
import { waitForLoopback } from '#core-tests/helpers/canvas/font-loopback'
import { noop } from 'es-toolkit'

import type { CanvasKit, Surface } from '@open-pencil/canvaskit'
import { SceneGraph, type ColorProfile } from '@open-pencil/scene-graph'
import { sleep } from '@open-pencil/std/timing'
import { asDouble } from '@open-pencil/test-support/doubles'

import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  type WorkerSurfaceAllocator
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'

const realCk = await getCanvasKit()

/** Brief wait confirming lost surfaces emit no spurious resize errors. */
const QUIET_MS = 25

function throwingPaint(): never {
  throw new Error('SkiaRenderer setup boom')
}

describe('worker surface mount throw-safety and context restore resync', () => {
  test('disposes allocated surface and releases context if mountSurface setup throws before assigning record.allocated', async () => {
    const pair = createCanvasTransferPortPair()
    let surfaceDisposed = 0
    let contextReleased = 0
    const allocator: WorkerSurfaceAllocator = {
      create() {
        return {
          surface: asDouble<Surface>({
            dispose() {
              surfaceDisposed++
            },
            delete() {
              surfaceDisposed++
            }
          }),
          glContext: null,
          presentation: 'srgb',
          sameContext: false,
          releaseContext() {
            contextReleased++
          }
        }
      }
    }
    const throwingCk = asDouble<CanvasKit>({
      ...realCk,
      Paint: throwingPaint
    })
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: allocator,
      loadCanvasKit: () => Promise.resolve(throwingCk)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    try {
      await host.bootstrap()
      await expect(
        host.attachSurface({
          surfaceId: 'surface-mount-throw',
          documentId: 'doc-mount-throw',
          canvas: null,
          width: 64,
          height: 64,
          dpr: 1,
          documentColorSpace: 'srgb',
          wideGamutDisplay: false
        })
      ).rejects.toThrow('SkiaRenderer setup boom')
      expect(surfaceDisposed).toBe(1)
      expect(contextReleased).toBe(1)
    } finally {
      host.dispose()
      runtime.dispose()
    }
  })

  test('defers document color-space sync while WebGL context is lost and resyncs previews on webglcontextrestored', async () => {
    const prevOffscreen = globalThis.OffscreenCanvas
    Object.assign(globalThis, { OffscreenCanvas: EventfulOffscreenCanvas })
    const pair = createCanvasTransferPortPair()
    let glLost = false
    const createdProfiles: ColorProfile[] = []
    let resizeCalls = 0
    const allocator: WorkerSurfaceAllocator = {
      create(ck, request) {
        createdProfiles.push(request.documentColorSpace)
        const surface = ck.MakeSurface(request.width, request.height)
        if (!surface) return null
        return {
          surface,
          glContext: asDouble<WebGL2RenderingContext>({
            isContextLost: () => glLost,
            getExtension: () => null
          }),
          presentation: request.wideGamutDisplay ? request.documentColorSpace : 'srgb',
          sameContext: false,
          releaseContext: noop
        }
      },
      resize() {
        resizeCalls++
        return null
      }
    }
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: allocator,
      loadCanvasKit: () => Promise.resolve(realCk)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const editor = createEditor()
    const errors: Error[] = []
    const restored: ColorProfile[] = []
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-lost-cs',
      surfaceId: 'surface-lost-cs',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onError: (err) => errors.push(err),
      onRestored: (profile) => restored.push(profile)
    })
    try {
      await host.bootstrap()
      const offscreen = new EventfulOffscreenCanvas()
      await controller.attach({
        canvas: asDouble<OffscreenCanvas>(offscreen),
        width: 64,
        height: 64,
        dpr: 1,
        documentColorSpace: 'srgb',
        wideGamutDisplay: true
      })

      // GL reports lost before webglcontextlost arrives: set-document must not resize or emit worker-error.
      glLost = true
      const p3Graph = new SceneGraph()
      p3Graph.documentColorSpace = 'display-p3'
      editor.replaceGraph(p3Graph)
      await sleep(QUIET_MS)
      expect(resizeCalls).toBe(0)
      expect(errors).toHaveLength(0)

      // Deliver lost + restored: remount picks up the deferred display-p3 color space and emits surface-restored.
      offscreen.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
      glLost = false
      offscreen.dispatchEvent(new Event('webglcontextrestored'))
      await waitForLoopback(() => restored.length === 1, 'surface-restored emitted')
      expect(createdProfiles.at(-1)).toBe('display-p3')
      expect(restored).toEqual(['display-p3'])
      expect(errors).toHaveLength(0)

      // Active transient preview must be re-synced after webglcontextrestored.
      const recorder = new realCk.PictureRecorder()
      const recCanvas = recorder.beginRecording(realCk.LTRBRect(0, 0, 64, 64))
      const paint = new realCk.Paint()
      paint.setColor(realCk.Color(240, 20, 180, 1))
      recCanvas.drawRect(realCk.LTRBRect(0, 0, 64, 64), paint)
      paint.delete()
      const picture = recorder.finishRecordingAsPicture()
      recorder.delete()
      const sentCommands: string[] = []
      const origHostPost = pair.hostEndpoint.postMessage.bind(pair.hostEndpoint)
      pair.hostEndpoint.postMessage = (message: unknown, transfer?: Transferable[]) => {
        if (typeof message === 'object' && message !== null && 'type' in message) {
          sentCommands.push(String(message.type))
        }
        origHostPost(message, transfer)
      }
      try {
        controller.remoteRenderer.transientPreviews.set('preview-1', {
          graph: editor.graph,
          pageId: editor.state.currentPageId,
          picture
        })
        sentCommands.length = 0
        offscreen.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
        offscreen.dispatchEvent(new Event('webglcontextrestored'))
        await waitForLoopback(() => restored.length === 2, 'second surface-restored emitted')
        expect(sentCommands).toContain('set-transient-preview')
      } finally {
        controller.remoteRenderer.transientPreviews.clear()
        picture.delete()
      }
    } finally {
      controller.dispose()
      host.dispose()
      runtime.dispose()
      Object.assign(globalThis, { OffscreenCanvas: prevOffscreen })
    }
  })
})
