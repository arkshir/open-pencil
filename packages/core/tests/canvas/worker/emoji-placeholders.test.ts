import { describe, expect, test } from 'bun:test'

import {
  loadFixtureFont,
  mountFontLoopback,
  renderLocalSceneRGBA,
  withOffscreenCanvasStub
} from '#core-tests/helpers/canvas/font-loopback'
import { noop } from 'es-toolkit'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { createSticky } from '@open-pencil/scene-graph/generated'

import type { WorkerPlaceholders } from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'
import { NOTO_COLOR_EMOJI_FAMILY } from '#core/text/emoji'
import { FontManager, fontManager } from '#core/text/font/manager'

const ck = await getCanvasKit()

class ColoredEmojiOffscreenCanvas {
  width: number
  height: number
  constructor(width: number, height: number) {
    this.width = width
    this.height = height
  }
  getContext(kind: string) {
    if (kind !== '2d') return null
    const w = this.width
    const h = this.height
    return {
      font: '',
      textBaseline: 'alphabetic',
      fillText: noop,
      getImageData() {
        const data = new Uint8ClampedArray(w * h * 4)
        for (let i = 0; i < data.length; i += 4) {
          data[i] = 240
          data[i + 1] = 120
          data[i + 2] = 30
          data[i + 3] = 255
        }
        return { data }
      }
    }
  }
}

class ContextlessOffscreenCanvas {
  getContext() {
    return null
  }
}

describe('canvas worker emoji, keycap, and localized placeholder pixel parity', () => {
  test('renders keycap sequences, OffscreenCanvas 2D platform emoji, and replicated Noto Color Emoji fallback with pixel parity', async () => {
    const sourceFonts = new FontManager()
    sourceFonts.setOnlineFontProviders({})
    const smallCaps = loadFixtureFont('SmallCapsTest.ttf')

    // 1. Keycap sequence parity (`1\u20E3`).
    const keycapGraph = new SceneGraph()
    const keycapPage = keycapGraph.getPages()[0]
    keycapGraph.createNode('TEXT', keycapPage.id, {
      x: 10,
      y: 12,
      width: 140,
      height: 40,
      text: '1\u20E3 2\u20E3',
      fontFamily: 'Inter',
      fontWeight: 400,
      fontSize: 24,
      fills: [colorToFill({ r: 0.1, g: 0.1, b: 0.15, a: 1 })]
    })
    const keycapEditor = createEditor({ graph: keycapGraph })
    keycapEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    const keycapSession = await mountFontLoopback({
      ck,
      editor: keycapEditor,
      sourceFonts,
      width: 160,
      height: 64,
      documentId: 'doc-keycap',
      surfaceId: 'surface-keycap'
    })
    try {
      keycapSession.controller.sendFrame(160, 64, 1)
      await keycapSession.waitSettled('keycap frame', 1)
      expect(keycapSession.readPixels()).toEqual(
        await renderLocalSceneRGBA(ck, keycapEditor, 160, 64)
      )
    } finally {
      keycapSession.dispose()
    }

    // 2. Platform emoji via worker OffscreenCanvas 2D context (saved + laid-out emoji).
    const emojiGraph = new SceneGraph()
    const emojiPage = emojiGraph.getPages()[0]
    await sourceFonts.loadFont('SavedEmojiMissingFont', 'Regular')
    expect(fontManager.isFaceMissing('SavedEmojiMissingFont', 'Regular')).toBe(false)
    emojiGraph.createNode('TEXT', emojiPage.id, {
      x: 8,
      y: 8,
      width: 64,
      height: 48,
      text: 'a',
      fontFamily: 'SavedEmojiMissingFont',
      fontSize: 28,
      fills: [colorToFill({ r: 0, g: 0, b: 0, a: 1 })],
      derivedTextGlyphs: [
        {
          commandsBlob: new Uint8Array(),
          x: 8,
          y: 34,
          fontSize: 28,
          emojiCodePoints: [0x61]
        }
      ]
    })
    emojiGraph.createNode('TEXT', emojiPage.id, {
      x: 44,
      y: 8,
      width: 36,
      height: 48,
      text: '🎉',
      fontFamily: 'Inter',
      fontSize: 24,
      fills: [colorToFill({ r: 0, g: 0, b: 0, a: 1 })]
    })
    const emojiEditor = createEditor({ graph: emojiGraph })
    emojiEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    await withOffscreenCanvasStub(ColoredEmojiOffscreenCanvas, async () => {
      const platformSession = await mountFontLoopback({
        ck,
        editor: emojiEditor,
        sourceFonts,
        width: 80,
        height: 64,
        documentId: 'doc-emoji-2d',
        surfaceId: 'surface-emoji-2d'
      })
      try {
        platformSession.controller.sendFrame(80, 64, 1)
        await platformSession.waitSettled('platform emoji frame', 1)
        const workerPixels = platformSession.readPixels()
        expect(fontManager.isFaceMissing('SavedEmojiMissingFont', 'Regular')).toBe(true)
        expect(workerPixels).toEqual(await renderLocalSceneRGBA(ck, emojiEditor, 80, 64))
        let sawOrange = false
        for (let i = 0; i < workerPixels.length; i += 4) {
          if (workerPixels[i] > 220 && workerPixels[i + 1] < 140 && workerPixels[i + 2] < 60) {
            sawOrange = true
            break
          }
        }
        expect(sawOrange).toBe(true)
      } finally {
        platformSession.dispose()
      }
    })

    // 3. Fallback to replicated Noto Color Emoji when worker OffscreenCanvas 2D returns null.
    await withOffscreenCanvasStub(ContextlessOffscreenCanvas, async () => {
      const notoSource = new FontManager()
      notoSource.setOnlineFontProviders({})
      const notoSession = await mountFontLoopback({
        ck,
        editor: emojiEditor,
        sourceFonts: notoSource,
        width: 80,
        height: 64,
        documentId: 'doc-emoji-noto',
        surfaceId: 'surface-emoji-noto'
      })
      try {
        notoSession.controller.sendFrame(80, 64, 1)
        await notoSession.waitSettled('emoji before noto replication', 1)
        const beforeNoto = notoSession.readPixels()

        const acksBefore = notoSession.acks.length
        await notoSource.markLoaded(NOTO_COLOR_EMOJI_FAMILY, 'Regular', smallCaps, 'registered')
        await notoSession.waitSettled('emoji after noto replication', acksBefore + 1)

        const afterNoto = notoSession.readPixels()
        expect(afterNoto).not.toEqual(beforeNoto)
        expect(afterNoto).toEqual(await renderLocalSceneRGBA(ck, emojiEditor, 80, 64))
      } finally {
        notoSession.dispose()
      }
    })
  })

  test('renders localized stickyPlaceholder on init and updates pixels on set-placeholders locale switch', async () => {
    const sourceFonts = new FontManager()
    sourceFonts.setOnlineFontProviders({})
    const graph = new SceneGraph()
    createSticky(graph, graph.getPages()[0].id, { author: 'Ada' })

    const editor = createEditor({ graph })
    editor.state.pageColor = { r: 0.96, g: 0.96, b: 0.96, a: 1 }

    const english: WorkerPlaceholders = {
      stickyPlaceholder: 'Type anything',
      connectorLabelPlaceholder: 'Add text'
    }
    const french: WorkerPlaceholders = {
      stickyPlaceholder: 'Écrivez ici',
      connectorLabelPlaceholder: 'Ajouter du texte'
    }

    const session = await mountFontLoopback({
      ck,
      editor,
      sourceFonts,
      width: 260,
      height: 260,
      placeholders: english,
      documentId: 'doc-placeholders',
      surfaceId: 'surface-placeholders'
    })
    try {
      session.controller.sendFrame(260, 260, 1)
      await session.waitSettled('initial english placeholder frame', 1)
      const enPixels = session.readPixels()
      expect(enPixels).toEqual(
        await renderLocalSceneRGBA(ck, editor, 260, 260, { placeholders: english })
      )
      expect(session.controller.remoteRenderer.connectorLabelPlaceholder).toBe('Add text')

      const acksBeforeSwitch = session.acks.length
      session.controller.setPlaceholders(french)
      await session.waitSettled('french placeholder redraw', acksBeforeSwitch + 1)

      const frPixels = session.readPixels()
      expect(frPixels).not.toEqual(enPixels)
      expect(frPixels).toEqual(
        await renderLocalSceneRGBA(ck, editor, 260, 260, { placeholders: french })
      )
      expect(session.controller.remoteRenderer.connectorLabelPlaceholder).toBe('Ajouter du texte')
    } finally {
      session.dispose()
    }
  })
})
