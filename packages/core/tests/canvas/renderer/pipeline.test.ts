import { expect, spyOn, test } from 'bun:test'

import { effect } from '#core-tests/canvas/blur/helpers'

import { SceneGraph, type Effect } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import { getCanvasKit } from '#core/canvaskit'
import { createDefaultEditorState } from '#core/editor'

const ck = await getCanvasKit()

function rendererWithFailingRect(effects: Effect[]) {
  const renderer = new SkiaRenderer(ck, expectDefined(ck.MakeSurface(40, 40), 'surface'))
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  graph.createNode('RECTANGLE', page.id, { width: 20, height: 20, effects })
  renderer.pageId = page.id
  renderer.viewportWidth = 40
  renderer.viewportHeight = 40
  const shapes = spyOn(renderer, 'renderShape').mockImplementation(() => {
    throw new Error('draw failed')
  })
  const render = () => renderer.render(graph, new Set(), {}, 1)
  const dispose = () => {
    shapes.mockRestore()
    renderer.destroy()
  }
  return { renderer, render, dispose }
}

test('a frame whose scene draw throws closes the saves it opened on the screen canvas', () => {
  const { renderer, render, dispose } = rendererWithFailingRect([])
  const canvas = renderer.surface.getCanvas()
  const entrySaves = canvas.getSaveCount()
  try {
    expect(render).toThrow('draw failed')
    expect(canvas.getSaveCount()).toBe(entrySaves)
  } finally {
    dispose()
  }
})

test('a layer-blurred node whose draw throws leaves the effect layer paint without a filter', () => {
  const { renderer, render, dispose } = rendererWithFailingRect([effect('LAYER_BLUR', 4)])
  const imageFilters = spyOn(renderer.effectLayerPaint, 'setImageFilter')
  try {
    expect(render).toThrow('draw failed')
    expect(imageFilters).toHaveBeenCalled()
    expect(imageFilters.mock.calls.at(-1)).toEqual([null])
  } finally {
    imageFilters.mockRestore()
    dispose()
  }
})

function pixelAt(renderer: SkiaRenderer, x: number, y: number): number[] {
  const bytes = expectDefined(
    renderer.surface.getCanvas().readPixels(x, y, {
      width: 1,
      height: 1,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB
    }),
    `pixel (${x}, ${y})`
  )
  return [bytes[0], bytes[1], bytes[2], bytes[3]]
}

test('renderFromEditorState defaults dpr to 1 without window and honours an explicit dpr', () => {
  const renderer = new SkiaRenderer(ck, expectDefined(ck.MakeSurface(40, 40), 'surface'))
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  graph.createNode('RECTANGLE', page.id, {
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }]
  })
  const state = createDefaultEditorState(page.id)
  state.pageColor = { r: 0, g: 0, b: 1, a: 1 }
  try {
    renderer.renderFromEditorState(state, graph, null, 20, 20, false, 'full', false)
    expect(renderer.dpr).toBe(1)
    expect(pixelAt(renderer, 5, 5)).toEqual([255, 0, 0, 255])
    expect(pixelAt(renderer, 15, 15)).toEqual([0, 0, 255, 255])

    renderer.renderFromEditorState(state, graph, null, 20, 20, false, 'full', false, 2)
    expect(renderer.dpr).toBe(2)
    expect(pixelAt(renderer, 15, 15)).toEqual([255, 0, 0, 255])
    expect(pixelAt(renderer, 25, 25)).toEqual([0, 0, 255, 255])
  } finally {
    renderer.destroy()
  }
})
