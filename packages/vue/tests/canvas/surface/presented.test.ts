import { describe, expect, test } from 'bun:test'

import type { RenderVersions } from '@open-pencil/core'

import { createPresentationReporter } from '#vue/canvas/surface/presented'

function createEditor() {
  const events: Array<{ kind: 'presented' | 'progressed'; versions: RenderVersions }> = []
  const editor = {
    state: { renderVersion: 1, sceneVersion: 1 },
    reportPresented: (versions: RenderVersions) => events.push({ kind: 'presented', versions }),
    reportProgress: (versions: RenderVersions) => events.push({ kind: 'progressed', versions })
  }
  return { editor, events }
}

function createRenderer() {
  return { tiledSceneCovered: false, tiledScene: { visibleTileProgress: 0 } }
}

describe('canvas presentation reports', () => {
  test('reports progress on a scene frame that only recorded pictures', () => {
    const { editor, events } = createEditor()
    const renderer = createRenderer()
    const reportPresented = createPresentationReporter(editor, { layer: 'scene' })

    reportPresented(renderer)
    renderer.tiledScene.visibleTileProgress = 1
    reportPresented(renderer)
    reportPresented(renderer)
    renderer.tiledSceneCovered = true
    reportPresented(renderer)

    expect(events.map((event) => event.kind)).toEqual(['progressed', 'presented'])
  })

  test('reports explicit acknowledged versions instead of newer live editor state versions', () => {
    const { editor, events } = createEditor()
    const renderer = createRenderer()
    const reportPresented = createPresentationReporter(editor, { layer: 'scene' })

    // Live editor state has already moved ahead while the worker ack is for an older frame.
    editor.state.renderVersion = 10
    editor.state.sceneVersion = 5

    renderer.tiledScene.visibleTileProgress = 2
    reportPresented(renderer, { renderVersion: 4, sceneVersion: 2 })

    renderer.tiledSceneCovered = true
    reportPresented(renderer, { renderVersion: 6, sceneVersion: 3 })

    expect(events).toEqual([
      { kind: 'progressed', versions: { renderVersion: 4, sceneVersion: 2 } },
      { kind: 'presented', versions: { renderVersion: 6, sceneVersion: 3 } }
    ])
  })
})
