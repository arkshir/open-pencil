import { afterEach, describe, expect, test } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'
import { createAnimationFrameQueue } from '@open-pencil/test-support/frame'

import { createEditorStore, type EditorStore } from '@/app/editor/session'

let store: EditorStore | undefined

afterEach(() => {
  store?.dispose()
  store = undefined
})

describe('save actions frame yield', () => {
  test('yields an animation frame before running synchronous save work', async () => {
    const frames = createAnimationFrameQueue()
    const requestDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
    const cancelDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame')
    globalThis.requestAnimationFrame = frames.requestAnimationFrame
    globalThis.cancelAnimationFrame = frames.cancelAnimationFrame
    try {
      let wrote = false
      store = createEditorStore(new SceneGraph())
      store.setDocumentSource('design.fig', 'fig')
      store.setKeptDocumentSource({
        keep: async () => {
          wrote = true
        }
      })
      store.markDocumentChanged()

      const saving = store.saveFigFile()
      await Promise.resolve()
      expect(frames.pending.size).toBe(1)
      expect(wrote).toBe(false)

      frames.draw()
      expect(await saving).toBe(true)
      expect(wrote).toBe(true)
    } finally {
      if (requestDescriptor)
        Object.defineProperty(globalThis, 'requestAnimationFrame', requestDescriptor)
      else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
      if (cancelDescriptor)
        Object.defineProperty(globalThis, 'cancelAnimationFrame', cancelDescriptor)
      else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
    }
  })
})
