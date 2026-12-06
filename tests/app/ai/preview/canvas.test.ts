import { describe, expect, test } from 'bun:test'

import { noop } from '@vueuse/core'

import type { RemoteCanvasRenderer } from '@open-pencil/core'
import { createOffscreenRenderer } from '@open-pencil/core/canvas'
import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { SceneGraph } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'

import { createCanvasJSXPreview, previewFocus } from '@/app/ai/preview/canvas'
import { createEditorStore } from '@/app/editor/session/create'
import { MAX_OUTLINE } from '@/app/presence/schema'
function page(graph: SceneGraph) {
  return expectDefined(graph.getPages()[0], 'page').id
}

describe('streamed JSX focus', () => {
  test('points at the element that appeared last and outlines what the JSX builds', () => {
    const graph = new SceneGraph()
    const card = graph.createNode('FRAME', page(graph), { x: 100, y: 50, width: 300, height: 200 })
    graph.createNode('TEXT', card.id, { x: 16, y: 16, width: 100, height: 20 })
    const footer = graph.createNode('FRAME', card.id, { x: 16, y: 120, width: 268, height: 60 })
    const button = graph.createNode('RECTANGLE', footer.id, { x: 8, y: 8, width: 80, height: 32 })

    const focus = expectDefined(previewFocus({ graph, renderedIds: [card.id] }), 'focus')
    // The source's last element: the button, the last child of the card's last child. The
    // cursor sits at its trailing corner, where content grows.
    expect(focus.cursor).toEqual({ x: 204, y: 210 })
    expect(focus.outline).toEqual([
      { x: 100, y: 50, width: 300, height: 200 },
      { x: 124, y: 178, width: 80, height: 32 }
    ])
    expect(button.id).toBeString()
  })

  test('a lone element is both the cursor and the outline, and outlines stay bounded', () => {
    const graph = new SceneGraph()
    const roots = Array.from({ length: MAX_OUTLINE + 4 }, (_, index) =>
      graph.createNode('RECTANGLE', page(graph), { x: index * 10, y: 0, width: 8, height: 8 })
    )
    const focus = expectDefined(
      previewFocus({ graph, renderedIds: roots.map((root) => root.id) }),
      'focus'
    )
    expect(focus.cursor).toEqual({ x: (MAX_OUTLINE + 3) * 10 + 8, y: 8 })
    expect(focus.outline).toHaveLength(MAX_OUTLINE)
  })

  test('nothing rendered yet has no focus', () => {
    expect(previewFocus({ graph: new SceneGraph(), renderedIds: [] })).toBeNull()
  })
})

function stubRemote(pageId: string): RemoteCanvasRenderer {
  let hudVisible = false
  return {
    tracksSceneSettlement: true,
    pageId,
    tiledSceneCovered: true,
    tiledScenePending: false,
    tiledScene: { invalidateNode: noop, invalidateStructure: noop, hasPendingWork: () => false },
    profiler: {
      get hudVisible() {
        return hudVisible
      },
      setVisible(visible: boolean) {
        hudVisible = visible
      }
    },
    transientPreviews: new Map(),
    invalidateVectorPath: noop,
    invalidateNodePicture: noop,
    forgetNode: noop,
    redrawPatternTargetsAround: noop,
    redrawNode: noop,
    forgetImage: noop
  }
}

describe('canvas JSX preview with remote renderers', () => {
  test('delivers recorded previews to both local and remote renderers and removes them on finish', async () => {
    const ck = await getCanvasKit()
    const store = createEditorStore()
    const local = expectDefined(await createOffscreenRenderer(ck), 'local renderer')
    const currentPageId = store.state.currentPageId
    local.pageId = currentPageId
    const remote = stubRemote(currentPageId)
    store.addRemoteCanvasRenderer(remote)
    store.setCanvasKit(ck, local)
    const preview = createCanvasJSXPreview(store, () => store.state.currentPageId, {
      activeTabOnly: false
    })
    try {
      preview.start('call-1')
      preview.delta('call-1', JSON.stringify({ jsx: '<Frame w={80} h={40} bg="#ff0000" />' }))
      await preview.flush('call-1')
      expect(local.transientPreviews.size).toBe(1)
      expect(remote.transientPreviews.size).toBe(1)
      preview.finish('call-1')
      expect(local.transientPreviews.size).toBe(0)
      expect(remote.transientPreviews.size).toBe(0)
    } finally {
      preview.clear()
      store.removeCanvasRenderer(local)
      local.destroy()
      store.dispose()
    }
  })

  test('records previews via store.renderer when only a remote renderer is attached', async () => {
    const ck = await getCanvasKit()
    const store = createEditorStore()
    const remote = stubRemote(store.state.currentPageId)
    store.addRemoteCanvasRenderer(remote)
    await store.ensureLocalRenderer(ck)
    const preview = createCanvasJSXPreview(store, () => store.state.currentPageId, {
      activeTabOnly: false
    })
    try {
      preview.start('call-remote')
      preview.delta('call-remote', JSON.stringify({ jsx: '<Frame w={60} h={30} bg="#00aa55" />' }))
      await preview.flush('call-remote')
      expect(remote.transientPreviews.size).toBe(1)
      const [, entry] = expectDefined([...remote.transientPreviews][0], 'remote preview entry')
      expect(entry.pageId).toBe(store.state.currentPageId)
      expect(entry.picture.serialize()).toBeInstanceOf(Uint8Array)
      preview.finish('call-remote')
      expect(remote.transientPreviews.size).toBe(0)
    } finally {
      preview.clear()
      store.dispose()
    }
  })

  test('toggles profiler HUD visibility cleanly on a remote-only renderer with offscreen fallback', async () => {
    const ck = await getCanvasKit()
    const store = createEditorStore()
    const remote = stubRemote(store.state.currentPageId)
    try {
      store.addRemoteCanvasRenderer(remote)
      await store.ensureLocalRenderer(ck)
      store.toggleProfiler()
      expect(remote.profiler.hudVisible).toBe(true)
      store.toggleProfiler()
      expect(remote.profiler.hudVisible).toBe(false)
    } finally {
      store.dispose()
    }
  })
})
