import { afterEach, describe, expect, test } from 'bun:test'

import { SceneGraph, type Fill, type Stroke } from '@open-pencil/scene-graph'
import { expectDefined, getNodeOrThrow } from '@open-pencil/test-support/assert'

import { createOffscreenRenderer, type SkiaRenderer } from '#core/canvas'
import type { TransientCanvasPreview } from '#core/canvas/renderer/transient-previews'
import { getCanvasKit } from '#core/canvaskit'
import {
  createEditor,
  isLocalCanvasRenderer,
  sampleSceneColor,
  type Editor,
  type RemoteCanvasRenderer
} from '#core/editor'
import { measureTextForLayout, textBaseline } from '#core/layout/text-measurement'
import { fontManager } from '#core/text/font/manager'
import { measureTextInk } from '#core/text/ink'

const ck = await getCanvasKit()

const RED: Fill = { type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }
const STROKE: Stroke = {
  type: 'SOLID',
  color: { r: 0, g: 0, b: 0, a: 1 },
  weight: 4,
  opacity: 1,
  visible: true,
  align: 'CENTER'
}

interface RecordedRemote extends RemoteCanvasRenderer {
  readonly calls: string[]
  setSettlement(next: {
    pageId?: string | null
    covered?: boolean
    pending?: boolean
    hasPendingWork?: boolean
  }): void
}

function createFakeRemote(initialPageId: string | null = null): RecordedRemote {
  const calls: string[] = []
  let hudVisible = false
  let pageId = initialPageId
  let covered = false
  let pending = true
  let pendingWork = true
  const transientPreviews = new Map<string, TransientCanvasPreview>()

  return {
    calls,
    tracksSceneSettlement: true,
    get pageId() {
      return pageId
    },
    get tiledSceneCovered() {
      return covered
    },
    get tiledScenePending() {
      return pending
    },
    connectorLabelPlaceholder: 'Add text',
    transientPreviews,
    profiler: {
      get hudVisible() {
        return hudVisible
      },
      setVisible(visible: boolean) {
        hudVisible = visible
        calls.push(`profiler:${visible}`)
      }
    },
    tiledScene: {
      invalidateNode(nodeId: string) {
        calls.push(`tileNode:${nodeId}`)
      },
      invalidateStructure(nodeId?: string) {
        calls.push(`tileStructure:${nodeId ?? '*'}`)
      },
      hasPendingWork() {
        return pendingWork
      }
    },
    invalidateVectorPath(nodeId: string) {
      calls.push(`vectorPath:${nodeId}`)
    },
    invalidateNodePicture(nodeId: string) {
      calls.push(`nodePicture:${nodeId}`)
    },
    forgetNode(nodeId: string) {
      calls.push(`forgetNode:${nodeId}`)
    },
    redrawPatternTargetsAround(nodeId: string) {
      calls.push(`pattern:${nodeId}`)
    },
    redrawNode(nodeId: string) {
      calls.push(`redrawNode:${nodeId}`)
    },
    forgetImage(hash: string) {
      calls.push(`forgetImage:${hash}`)
    },
    setSettlement(next) {
      if ('pageId' in next) pageId = next.pageId ?? null
      if (next.covered !== undefined) covered = next.covered
      if (next.pending !== undefined) pending = next.pending
      if (next.hasPendingWork !== undefined) pendingWork = next.hasPendingWork
    }
  }
}

const cleanup: (() => void)[] = []

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()?.()
})

function trackedEditor(): Editor {
  const editor = createEditor()
  cleanup.push(() => editor.dispose())
  return editor
}

async function trackedLocalRenderer(): Promise<SkiaRenderer> {
  const renderer = expectDefined(await createOffscreenRenderer(ck), 'offscreen renderer')
  cleanup.push(() => {
    if (!renderer.isDestroyed()) renderer.destroy()
  })
  return renderer
}

function assertSyncQueriesWork(editor: Editor) {
  const local = expectDefined(editor.renderer, 'local renderer')
  expect(isLocalCanvasRenderer(local)).toBe(true)
  const pageId = editor.state.currentPageId

  // Text, ink, and baseline measurement run synchronously through the installed local measurers.
  const text = editor.graph.createNode('TEXT', pageId, {
    text: 'Hello',
    fontFamily: 'Inter',
    fontSize: 16,
    fontWeight: 400,
    width: 100,
    height: 24,
    textAutoResize: 'WIDTH_AND_HEIGHT'
  })
  const measured = measureTextForLayout(text)
  expect(measured.width).toBeGreaterThan(0)
  expect(measured.height).toBeGreaterThan(0)
  expect(measureTextInk(text)).toBeDefined()
  expect(textBaseline(text)).toBeGreaterThan(0)

  // Eyedropper sampling reads actual drawn scene pixels synchronously.
  const swatch = editor.graph.createNode('RECTANGLE', pageId, {
    x: 0,
    y: 0,
    width: 20,
    height: 20,
    fills: [RED]
  })
  const sampled = expectDefined(
    sampleSceneColor(local.ck, local, editor.graph, pageId, 10, 10),
    'sampled color'
  )
  expect(sampled.r).toBeCloseTo(1, 2)
  expect(sampled.g).toBeCloseTo(0, 2)
  expect(sampled.b).toBeCloseTo(0, 2)

  // Vector flattening produces a VECTOR node synchronously.
  editor.select([swatch.id])
  const flattenedId = expectDefined(editor.flattenSelected(), 'flattened vector id')
  expect(getNodeOrThrow(editor.graph, flattenedId).type).toBe('VECTOR')

  // Outline stroke expands a stroked shape synchronously.
  const stroked = editor.graph.createNode('RECTANGLE', pageId, {
    x: 40,
    y: 0,
    width: 20,
    height: 20,
    fills: [RED],
    strokes: [STROKE]
  })
  editor.select([stroked.id])
  const outlined = expectDefined(editor.outlineStrokeSelected(), 'outlined ids')
  expect(outlined.length).toBeGreaterThan(0)

  // Boolean group bounds fit the computed union synchronously.
  const a = editor.graph.createNode('RECTANGLE', pageId, {
    x: 100,
    y: 0,
    width: 20,
    height: 20,
    fills: [RED]
  })
  const b = editor.graph.createNode('RECTANGLE', pageId, {
    x: 110,
    y: 0,
    width: 20,
    height: 20,
    fills: [RED]
  })
  editor.select([a.id, b.id])
  const groupId = expectDefined(editor.booleanOperationSelected('UNION'), 'boolean id')
  const booleanNode = getNodeOrThrow(editor.graph, groupId)
  expect(booleanNode.width).toBe(30)
  expect(booleanNode.height).toBe(20)
}

describe('editor remote canvas renderer registry', () => {
  test('registers a remote handle in canvasRenderers without overwriting editor.renderer and forwards invalidations', () => {
    const editor = trackedEditor()
    const pageId = editor.state.currentPageId
    const remote = createFakeRemote(pageId)

    editor.addRemoteCanvasRenderer(remote)
    expect(editor.renderer).toBeNull()
    expect(editor.canvasRenderers).toHaveLength(1)
    expect(editor.canvasRenderers[0]).toBe(remote)
    expect(isLocalCanvasRenderer(remote)).toBe(false)

    // Settlement status is exposed directly on the registered handle.
    expect(remote.tracksSceneSettlement).toBe(true)
    expect(remote.pageId).toBe(pageId)
    expect(remote.tiledSceneCovered).toBe(false)
    expect(remote.tiledScenePending).toBe(true)
    expect(remote.tiledScene.hasPendingWork()).toBe(true)
    remote.setSettlement({ covered: true, pending: false, hasPendingWork: false })
    expect(remote.tiledSceneCovered).toBe(true)
    expect(remote.tiledScenePending).toBe(false)
    expect(remote.tiledScene.hasPendingWork()).toBe(false)

    // Graph edits, transform previews, deletions, font unblocks, and graph replacement forward to remote.
    const rect = editor.graph.createNode('RECTANGLE', pageId, {
      x: 0,
      y: 0,
      width: 40,
      height: 40
    })
    expect(remote.calls).toContain(`tileStructure:${rect.id}`)

    remote.calls.length = 0
    editor.graph.updateNodePreview(rect.id, { x: 12 })
    expect(remote.calls).toContain(`tileNode:${rect.id}`)
    expect(remote.calls).not.toContain(`nodePicture:${rect.id}`)

    remote.calls.length = 0
    editor.graph.updateNode(rect.id, { opacity: 0.5 })
    expect(remote.calls).toContain(`nodePicture:${rect.id}`)
    expect(remote.calls).toContain(`tileNode:${rect.id}`)

    remote.calls.length = 0
    fontManager.blockNodesUntilFontsResolve(editor.graph, [rect.id])
    fontManager.unblockNodes(editor.graph, [rect.id])
    expect(remote.calls).toContain(`redrawNode:${rect.id}`)

    remote.calls.length = 0
    editor.graph.deleteNode(rect.id)
    expect(remote.calls).toContain(`forgetNode:${rect.id}`)

    remote.calls.length = 0
    editor.replaceGraph(new SceneGraph())
    expect(remote.calls).toContain('tileStructure:*')

    // Profiler visibility toggles via the handle contract.
    remote.profiler.setVisible(true)
    expect(remote.profiler.hudVisible).toBe(true)

    editor.removeRemoteCanvasRenderer(remote)
    expect(editor.canvasRenderers).toHaveLength(0)
  })

  test('allows remote registration and offscreen initialization while the document is read-only', async () => {
    const editor = trackedEditor()
    const remote = createFakeRemote(editor.state.currentPageId)
    editor.setReadOnly(true)

    expect(() => editor.addRemoteCanvasRenderer(remote)).not.toThrow()
    const fallback = await editor.ensureLocalRenderer(ck)
    expect(fallback).not.toBeNull()
    expect(() => editor.removeRemoteCanvasRenderer(remote)).not.toThrow()
    expect(expectDefined(fallback, 'fallback').isDestroyed()).toBe(true)
  })

  test('attaching and removing a remote handle keeps the local renderer and synchronous queries intact', async () => {
    const editor = trackedEditor()
    const local = await trackedLocalRenderer()
    const remote = createFakeRemote(editor.state.currentPageId)

    editor.setCanvasKit(ck, local)
    editor.addRemoteCanvasRenderer(remote)
    expect(editor.renderer === local).toBe(true)
    expect(editor.canvasRenderers.map((r) => (r === local ? 'local' : 'remote'))).toEqual([
      'local',
      'remote'
    ])
    assertSyncQueriesWork(editor)

    editor.removeRemoteCanvasRenderer(remote)
    expect(editor.renderer === local).toBe(true)
    expect(editor.canvasRenderers.map((r) => (r === local ? 'local' : 'remote'))).toEqual(['local'])
    expect(local.isDestroyed()).toBe(false)
    assertSyncQueriesWork(editor)

    editor.removeCanvasRenderer(local)
    expect(editor.renderer).toBeNull()
    expect(
      textBaseline(editor.graph.createNode('TEXT', editor.state.currentPageId, {}))
    ).toBeUndefined()
  })

  test('removing a local renderer while a remote handle remains never promotes the remote to editor.renderer', async () => {
    const editor = trackedEditor()
    const localA = await trackedLocalRenderer()
    const localB = await trackedLocalRenderer()
    const remote = createFakeRemote(editor.state.currentPageId)

    editor.addRemoteCanvasRenderer(remote)
    editor.setCanvasKit(ck, localA)
    editor.setCanvasKit(ck, localB)
    expect(editor.renderer === localB).toBe(true)

    editor.removeCanvasRenderer(localB)
    expect(editor.renderer === localA).toBe(true)

    editor.removeCanvasRenderer(localA)
    expect(editor.renderer).toBeNull()
    expect(editor.canvasRenderers.map((r) => r === remote)).toEqual([true])
  })

  test('initializes a minimal offscreen local renderer when only a remote handle is attached and cleans it up on replacement or removal', async () => {
    const editor = trackedEditor()
    const remoteA = createFakeRemote(editor.state.currentPageId)
    const remoteB = createFakeRemote(editor.state.currentPageId)
    editor.addRemoteCanvasRenderer(remoteA)
    editor.addRemoteCanvasRenderer(remoteB)

    // Concurrent calls share a single 1x1 offscreen renderer with settlement tracking disabled.
    const [first, second] = await Promise.all([
      editor.ensureLocalRenderer(ck),
      editor.ensureLocalRenderer(ck)
    ])
    const offscreen = expectDefined(first, 'offscreen fallback')
    expect(second === offscreen).toBe(true)
    expect(editor.renderer === offscreen).toBe(true)
    expect(offscreen.tracksSceneSettlement).toBe(false)
    expect([offscreen.surface.width(), offscreen.surface.height()]).toEqual([1, 1])
    expect(offscreen.fontsLoaded).toBe(true)
    // Internal offscreen fallback does not pollute canvasRenderers.
    expect(editor.canvasRenderers.map((r) => (r === remoteA ? 'a' : 'b'))).toEqual(['a', 'b'])

    assertSyncQueriesWork(editor)

    // Removing one remote keeps the fallback alive while another remote stays attached.
    editor.removeRemoteCanvasRenderer(remoteA)
    expect(editor.renderer === offscreen).toBe(true)
    expect(offscreen.isDestroyed()).toBe(false)

    // Removing the last remote tears down the editor-owned fallback and releases measurers.
    editor.removeRemoteCanvasRenderer(remoteB)
    expect(editor.renderer).toBeNull()
    expect(offscreen.isDestroyed()).toBe(true)
    expect(
      textBaseline(editor.graph.createNode('TEXT', editor.state.currentPageId, {}))
    ).toBeUndefined()

    // Re-attaching a remote and then attaching a real local renderer replaces & destroys the fallback.
    editor.addRemoteCanvasRenderer(remoteA)
    const fallback2 = expectDefined(await editor.ensureLocalRenderer(ck), 'second fallback')
    const overlay = await trackedLocalRenderer()
    editor.setCanvasKit(ck, overlay)
    expect(editor.renderer === overlay).toBe(true)
    expect(fallback2.isDestroyed()).toBe(true)
    expect(overlay.isDestroyed()).toBe(false)
  })

  test('attaching a local renderer, removing the last remote, or disposing while ensureLocalRenderer is in flight drops the superseded fallback', async () => {
    const editor = trackedEditor()
    const remote = createFakeRemote(editor.state.currentPageId)
    const overlay = await trackedLocalRenderer()
    editor.addRemoteCanvasRenderer(remote)

    const inFlight = editor.ensureLocalRenderer(ck)
    editor.setCanvasKit(ck, overlay)
    expect((await inFlight) === overlay).toBe(true)
    expect(editor.renderer === overlay).toBe(true)

    const editor2 = trackedEditor()
    const remote2 = createFakeRemote(editor2.state.currentPageId)
    editor2.addRemoteCanvasRenderer(remote2)
    const cancelledByRemove = editor2.ensureLocalRenderer(ck)
    editor2.removeRemoteCanvasRenderer(remote2)
    expect(await cancelledByRemove).toBeNull()
    expect(editor2.renderer).toBeNull()

    const editor3 = trackedEditor()
    const remote3 = createFakeRemote(editor3.state.currentPageId)
    editor3.addRemoteCanvasRenderer(remote3)
    const cancelledByDispose = editor3.ensureLocalRenderer(ck)
    editor3.dispose()
    expect(await cancelledByDispose).toBeNull()
    expect(editor3.renderer).toBeNull()
  })

  test('shader effect frame rendering uses the local renderer even when a remote handle is registered first, and notifies both on forgetImage', async () => {
    const editor = trackedEditor()
    const pageId = editor.state.currentPageId
    const remote = createFakeRemote(pageId)
    const local = await trackedLocalRenderer()
    // Register remote FIRST so iterating canvasRenderers hits remote before local.
    editor.addRemoteCanvasRenderer(remote)
    editor.setCanvasKit(ck, local)

    const frame = editor.graph.createNode('FRAME', pageId, {
      width: 20,
      height: 20,
      fills: [RED],
      effects: [
        {
          type: 'DROP_SHADOW',
          color: { r: 0, g: 0, b: 0, a: 1 },
          offset: { x: 0, y: 4 },
          radius: 0,
          spread: 0,
          visible: true
        }
      ]
    })
    const sampleSurface = expectDefined(ck.MakeSurface(20, 20), 'png surface')
    const snapshot = sampleSurface.makeImageSnapshot()
    const png = expectDefined(snapshot.encodeToBytes(), 'png bytes')
    snapshot.delete()
    sampleSurface.dispose()
    let sawInput = false
    editor.setShaderRasterizer({
      render: (_preset, _size, input) => {
        sawInput = input !== undefined && input.byteLength > 0
        return Promise.resolve(png)
      }
    })
    editor.setShaderEffect([frame.id], 0, { components: [{ type: 'WaveDistortion' }] })
    remote.calls.length = 0
    await editor.settleShaderFrames()
    expect(sawInput).toBe(true)
    expect(remote.calls.some((call) => call.startsWith('forgetImage:'))).toBe(true)
  })
})
