import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair,
  readSurfaceRGBA
} from '#core-tests/helpers/canvas/worker-loopback'

import type { CanvasKit, SkPicture } from '@open-pencil/canvaskit'
import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'

const ck = await getCanvasKit()

const WIDTH = 100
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

function recordRectPicture(
  x: number,
  y: number,
  width: number,
  height: number,
  rgba: [number, number, number, number]
): SkPicture {
  const recorder = new ck.PictureRecorder()
  const paint = new ck.Paint()
  try {
    const canvas = recorder.beginRecording(ck.XYWHRect(0, 0, WIDTH, HEIGHT))
    paint.setColor(ck.Color4f(rgba[0], rgba[1], rgba[2], rgba[3]))
    canvas.drawRect(ck.XYWHRect(x, y, width, height), paint)
    const picture = recorder.finishRecordingAsPicture()
    restores.push(() => {
      if (!picture.isDeleted()) picture.delete()
    })
    return picture
  } finally {
    paint.delete()
    recorder.delete()
  }
}

/** Tracks every `SkPicture` created by `ck.MakePicture` inside the worker and its `.delete()`. */
function trackMakePicture(base: CanvasKit) {
  let created = 0
  let deleted = 0
  const original = base.MakePicture.bind(base)
  const spy = spyOn(base, 'MakePicture').mockImplementation((bytes) => {
    const pic = original(bytes)
    if (!pic) return null
    created++
    let alreadyDeleted = false
    const originalDelete = pic.delete.bind(pic)
    pic.delete = () => {
      if (!alreadyDeleted) {
        alreadyDeleted = true
        deleted++
      }
      originalDelete()
    }
    return pic
  })
  restores.push(() => spy.mockRestore())
  return {
    ck: base,
    counts: () => ({ created, deleted, live: created - deleted })
  }
}

async function renderLocalWithPreviews(
  editor: ReturnType<typeof createEditor>,
  entries: Array<
    [
      string,
      {
        graph: SceneGraph
        pageId: string
        picture: SkPicture
        replaceId?: string
        insertIndex?: number
      }
    ]
  >
): Promise<Uint8Array> {
  const surface = expectDefined(ck.MakeSurface(WIDTH, HEIGHT), 'local surface')
  const renderer = new SkiaRenderer(ck, surface)
  try {
    await renderer.loadFonts()
    for (const [id, preview] of entries) renderer.transientPreviews.set(id, preview)
    renderer.renderFromEditorState(
      editor.state,
      editor.graph,
      null,
      WIDTH,
      HEIGHT,
      false,
      'scene',
      false,
      1
    )
    return readSurfaceRGBA(ck, surface, WIDTH, HEIGHT)
  } finally {
    renderer.destroy()
  }
}

describe('canvas worker transient JSX previews', () => {
  test('renders show, insertIndex, replaceId, overwrite, and delete with pixel parity and deterministic SkPicture disposal', async () => {
    const editor = createEditor()
    restores.push(() => editor.dispose())
    editor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }
    const pageId = editor.state.currentPageId
    const baseRect = editor.graph.createNode('RECTANGLE', pageId, {
      x: 20,
      y: 20,
      width: 40,
      height: 40,
      fills: [colorToFill({ r: 0.1, g: 0.2, b: 0.9, a: 1 })]
    })

    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const tracker = trackMakePicture(ck)
    let ackCount = 0
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(tracker.ck)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-preview',
      surfaceId: 'surface-preview',
      shouldShowRulers: () => false,
      ensureLocalRenderer: false,
      onFrameAck: () => ackCount++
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

    controller.sendFrame(WIDTH, HEIGHT, 1)
    await waitFor(() => ackCount >= 1, 'baseline frame')
    const baselinePixels = await renderLocalWithPreviews(editor, [])
    expect(
      readSurfaceRGBA(ck, expectDefined(surfaces.getLatestSurface(), 'base'), WIDTH, HEIGHT)
    ).toEqual(baselinePixels)

    // 1. Show an inserted preview BELOW baseRect (insertIndex: 0).
    const greenBehind = recordRectPicture(10, 10, 40, 40, [0.1, 0.85, 0.2, 1])
    const behindEntry = { graph: editor.graph, pageId, picture: greenBehind, insertIndex: 0 }
    const beforeShow = ackCount
    controller.remoteRenderer.transientPreviews.set('p-1', behindEntry)
    expect(controller.remoteRenderer.transientPreviews.size).toBe(1)
    expect([...controller.remoteRenderer.transientPreviews].map(([key]) => key)).toEqual(['p-1'])
    expect(greenBehind.isDeleted()).toBe(false)

    await waitFor(() => ackCount > beforeShow, 'preview insertIndex frame')
    expect(tracker.counts()).toEqual({ created: 1, deleted: 0, live: 1 })
    expect(
      readSurfaceRGBA(ck, expectDefined(surfaces.getLatestSurface(), 'behind'), WIDTH, HEIGHT)
    ).toEqual(await renderLocalWithPreviews(editor, [['p-1', behindEntry]]))

    // 2. Overwrite the same preview id with a replacement picture (replaceId: baseRect.id).
    const redReplace = recordRectPicture(20, 20, 40, 40, [0.95, 0.15, 0.15, 1])
    const replaceEntry = {
      graph: editor.graph,
      pageId,
      picture: redReplace,
      replaceId: baseRect.id
    }
    const beforeReplace = ackCount
    controller.remoteRenderer.transientPreviews.set('p-1', replaceEntry)
    await waitFor(() => ackCount > beforeReplace, 'preview replace frame')
    expect(tracker.counts()).toEqual({ created: 2, deleted: 1, live: 1 })
    expect(
      readSurfaceRGBA(ck, expectDefined(surfaces.getLatestSurface(), 'replaced'), WIDTH, HEIGHT)
    ).toEqual(await renderLocalWithPreviews(editor, [['p-1', replaceEntry]]))

    // 3. Delete preview -> restores baseline pixels and deletes deserialized SkPicture.
    const beforeDelete = ackCount
    expect(controller.remoteRenderer.transientPreviews.delete('p-1')).toBe(true)
    expect(controller.remoteRenderer.transientPreviews.delete('p-1')).toBe(false)
    expect(controller.remoteRenderer.transientPreviews.size).toBe(0)
    await waitFor(() => ackCount > beforeDelete, 'preview delete frame')
    expect(tracker.counts()).toEqual({ created: 2, deleted: 2, live: 0 })
    expect(
      readSurfaceRGBA(ck, expectDefined(surfaces.getLatestSurface(), 'restored'), WIDTH, HEIGHT)
    ).toEqual(baselinePixels)

    // 4. Add two previews, then dispose surface -> both worker SkPictures deleted deterministically.
    const yellowA = recordRectPicture(0, 0, 20, 20, [0.95, 0.9, 0.1, 1])
    const cyanB = recordRectPicture(60, 0, 20, 20, [0.1, 0.9, 0.95, 1])
    controller.remoteRenderer.transientPreviews.set('p-a', {
      graph: editor.graph,
      pageId,
      picture: yellowA
    })
    controller.remoteRenderer.transientPreviews.set('p-b', {
      graph: editor.graph,
      pageId,
      picture: cyanB
    })
    await waitFor(() => tracker.counts().live === 2, 'two live worker previews')

    controller.dispose()
    await waitFor(() => tracker.counts().live === 0, 'all worker previews disposed')
    expect(tracker.counts()).toEqual({ created: 4, deleted: 4, live: 0 })
  })

  test('drops previews bound to a replaced graph and clears all worker pictures on clear()', async () => {
    const editor = createEditor()
    restores.push(() => editor.dispose())
    const pageId = editor.state.currentPageId
    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const tracker = trackMakePicture(ck)
    const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
      surfaceAllocator: surfaces.allocator,
      loadCanvasKit: () => Promise.resolve(tracker.ck)
    })
    const host = createCanvasWorkerHost({
      workerFactory: () => pair.hostEndpoint,
      assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
    })
    const controller = createWorkerSceneController({
      host,
      editor,
      documentId: 'doc-preview-clear',
      surfaceId: 'surface-preview-clear',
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

    const pic = recordRectPicture(5, 5, 30, 30, [0.9, 0.1, 0.5, 1])
    controller.remoteRenderer.transientPreviews.set('old-doc', {
      graph: editor.graph,
      pageId,
      picture: pic
    })
    await waitFor(() => tracker.counts().live === 1, 'old-doc preview mounted')

    editor.replaceGraph(new SceneGraph())
    await waitFor(() => tracker.counts().live === 0, 'old-doc preview deleted after graph:replaced')

    const nextPageId = editor.state.currentPageId
    controller.remoteRenderer.transientPreviews.set('new-doc', {
      graph: editor.graph,
      pageId: nextPageId,
      picture: pic
    })
    await waitFor(() => tracker.counts().live === 1, 'new-doc preview mounted')

    controller.remoteRenderer.transientPreviews.clear()
    expect(controller.remoteRenderer.transientPreviews.size).toBe(0)
    await waitFor(() => tracker.counts().live === 0, 'new-doc preview deleted after clear()')
  })
})
