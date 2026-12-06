import { describe, expect, test } from 'bun:test'

import { SceneGraph } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer } from '#core/canvas'
import { drawSavedEmoji } from '#core/canvas/text/emoji'
import { getCanvasKit } from '#core/canvaskit'
import { canDrawPlatformEmoji, NOTO_COLOR_EMOJI_FAMILY } from '#core/text/emoji'
import { resetFontCollection } from '#core/text/font/collection'
import { FontManager } from '#core/text/font/manager'

const ck = await getCanvasKit()

async function withContextlessOffscreenCanvas<T>(run: () => T | Promise<T>): Promise<T> {
  const previous: unknown = Reflect.get(globalThis, 'OffscreenCanvas')
  class StubOffscreenCanvas {
    getContext() {
      return null
    }
  }
  Reflect.set(globalThis, 'OffscreenCanvas', StubOffscreenCanvas)
  try {
    return await run()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'OffscreenCanvas')
    else Reflect.set(globalThis, 'OffscreenCanvas', previous)
  }
}

function hasOpaqueInk(renderer: SkiaRenderer): boolean {
  const pixels = expectDefined(
    renderer.surface.getCanvas().readPixels(0, 0, {
      width: 40,
      height: 40,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB
    }),
    'emoji surface pixels'
  )
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] > 0) return true
  }
  return false
}

describe('emoji rasterization fallback', () => {
  test('falls back to Noto keyed by fontGeneration when OffscreenCanvas 2D context is unavailable', async () => {
    const fonts = new FontManager()
    const provider = fonts.acquireProvider(ck)
    const surface = expectDefined(ck.MakeSurface(40, 40), 'surface')
    const renderer = new SkiaRenderer(ck, surface)
    renderer.fontProvider = provider
    renderer.fontGeneration = 1

    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const node = graph.createNode('TEXT', page.id, {
      x: 0,
      y: 0,
      width: 40,
      height: 40,
      fontSize: 24,
      derivedTextGlyphs: [
        {
          commandsBlob: new Uint8Array(),
          x: 4,
          y: 28,
          fontSize: 24,
          emojiCodePoints: [0x41]
        }
      ]
    })

    const fontBytes = expectDefined(
      await fonts.fetchBundledFont('/InterVariable.ttf'),
      'InterVariable.ttf'
    )

    try {
      await withContextlessOffscreenCanvas(() => {
        expect(canDrawPlatformEmoji()).toBe(true)
        const canvas = renderer.surface.getCanvas()
        canvas.clear(ck.TRANSPARENT)
        drawSavedEmoji(renderer, canvas, node)
        expect(hasOpaqueInk(renderer)).toBe(false)

        // Register a font under Noto Color Emoji and bump fontGeneration: must retry instead of
        // staying permanently cached as platform:A -> null.
        provider.registerFont(fontBytes, NOTO_COLOR_EMOJI_FAMILY)
        resetFontCollection(provider)
        renderer.fontGeneration = 2

        canvas.clear(ck.TRANSPARENT)
        drawSavedEmoji(renderer, canvas, node)
        expect(hasOpaqueInk(renderer)).toBe(true)
      })
    } finally {
      renderer.fontProvider = null
      renderer.destroy()
      fonts.releaseProvider(provider)
    }
  })
})
