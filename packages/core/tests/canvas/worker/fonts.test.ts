import { describe, expect, test } from 'bun:test'

import {
  loadFixtureFont,
  mountFontLoopback,
  renderLocalSceneRGBA,
  waitForLoopback
} from '#core-tests/helpers/canvas/font-loopback'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { sleep } from '@open-pencil/std/timing'

import { findAffectedTextNodeIds } from '#core/canvas/worker/fonts'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'
import { NOTO_COLOR_EMOJI_FAMILY } from '#core/text/emoji'
import { FontManager, fontManager } from '#core/text/font/manager'

const ck = await getCanvasKit()

/** Brief wait confirming no unexpected extra render occurred while a node stays blocked. */
const SETTLE_PAUSE_MS = 20

describe('canvas worker font replication and blocked-node pixel parity', () => {
  test('replicates variable fonts once across styles without detaching main-thread buffers and matches local pixel parity', async () => {
    const sourceFonts = new FontManager()
    sourceFonts.setOnlineFontProviders({})
    const varBytes = loadFixtureFont('InterVariable-Named.ttf')
    const expectedLength = varBytes.byteLength
    const expectedPrefix = Array.from(new Uint8Array(varBytes, 0, 24))

    expect(fontManager.isLoaded('LoopbackVar')).toBe(false)
    await sourceFonts.markLoaded('LoopbackVar', 'Regular', varBytes, 'registered')
    await sourceFonts.markLoaded('LoopbackVar', 'Bold', varBytes, 'registered')

    const makeGraph = (family: string) => {
      const graph = new SceneGraph()
      const page = graph.getPages()[0]
      graph.createNode('TEXT', page.id, {
        x: 8,
        y: 8,
        width: 180,
        height: 28,
        text: 'Light Axis',
        fontFamily: family,
        fontWeight: 400,
        fontSize: 20,
        fontVariations: [{ axis: 'wght', value: 200 }],
        fills: [colorToFill({ r: 0.08, g: 0.08, b: 0.1, a: 1 })]
      })
      graph.createNode('TEXT', page.id, {
        x: 8,
        y: 44,
        width: 180,
        height: 28,
        text: 'Heavy Axis',
        fontFamily: family,
        fontWeight: 700,
        fontSize: 20,
        fontVariations: [{ axis: 'wght', value: 850 }],
        fills: [colorToFill({ r: 0.08, g: 0.08, b: 0.1, a: 1 })]
      })
      return graph
    }

    const workerEditor = createEditor({ graph: makeGraph('LoopbackVar') })
    workerEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    const session = await mountFontLoopback({
      ck,
      editor: workerEditor,
      sourceFonts,
      width: 200,
      height: 88
    })
    try {
      session.controller.sendFrame(200, 88, 1)
      await session.waitSettled('variable font initial parity', 1)

      // Live-adding a third weight reuses the same fileId with zero extra bytes sent.
      await sourceFonts.markLoaded('LoopbackVar', 'SemiBold', varBytes.slice(0), 'registered')
      await waitForLoopback(
        () => fontManager.isStyleLoaded('LoopbackVar', 'SemiBold'),
        'replicated SemiBold style'
      )

      const fontSyncs = session.sent.filter((cmd) => cmd.type === 'sync-fonts')
      expect(fontSyncs.length).toBeGreaterThanOrEqual(2)
      const totalFilesTransferred = fontSyncs.reduce((sum, cmd) => sum + cmd.update.files.length, 0)
      expect(totalFilesTransferred).toBe(1)

      // Source buffer stayed attached and intact after Transferable cloning.
      expect(varBytes.byteLength).toBe(expectedLength)
      expect(Array.from(new Uint8Array(varBytes, 0, 24))).toEqual(expectedPrefix)
      expect(fontManager.loadedData('LoopbackVar', 'Regular')).toBe(
        fontManager.loadedData('LoopbackVar', 'Bold')
      )

      await fontManager.markLoaded('DirectRefVar', 'Regular', varBytes.slice(0), 'registered')
      await fontManager.markLoaded('DirectRefVar', 'Bold', varBytes.slice(0), 'registered')
      const localEditor = createEditor({ graph: makeGraph('DirectRefVar') })
      localEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

      const workerPixels = session.readPixels()
      const localPixels = await renderLocalSceneRGBA(ck, localEditor, 200, 88)
      expect(workerPixels).toEqual(localPixels)

      const half = workerPixels.length / 2
      expect(workerPixels.subarray(0, half)).not.toEqual(workerPixels.subarray(half))
    } finally {
      session.dispose()
    }
  })

  test('replicates supplemental font shards in rule order (including markLoadedAhead) with pixel parity', async () => {
    const sourceFonts = new FontManager()
    sourceFonts.setOnlineFontProviders({})
    const latin = loadFixtureFont('InterVariable-Latin.ttf')
    const arabic = loadFixtureFont('NotoNaskhArabic-Regular.ttf')
    const smallCaps = loadFixtureFont('SmallCapsTest.ttf')

    expect(fontManager.isLoaded('LoopbackShard')).toBe(false)
    await sourceFonts.markLoaded('LoopbackShard', 'Regular', arabic, 'registered')
    await sourceFonts.addFaceShard('LoopbackShard', 'Regular', smallCaps, 2)
    await sourceFonts.addFaceShard('LoopbackShard', 'Regular', latin, 1)

    const makeGraph = (family: string) => {
      const graph = new SceneGraph()
      const page = graph.getPages()[0]
      graph.createNode('TEXT', page.id, {
        x: 8,
        y: 12,
        width: 220,
        height: 40,
        text: 'Hello مرحبا',
        fontFamily: family,
        fontWeight: 400,
        fontSize: 22,
        fills: [colorToFill({ r: 0.05, g: 0.05, b: 0.05, a: 1 })]
      })
      return graph
    }

    const workerEditor = createEditor({ graph: makeGraph('LoopbackShard') })
    workerEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    const session = await mountFontLoopback({
      ck,
      editor: workerEditor,
      sourceFonts,
      width: 240,
      height: 64
    })
    try {
      session.controller.sendFrame(240, 64, 1)
      await session.waitSettled('sharded font initial parity', 1)

      await fontManager.markLoaded('DirectRefShard', 'Regular', arabic.slice(0), 'registered')
      await fontManager.addFaceShard('DirectRefShard', 'Regular', smallCaps.slice(0), 2)
      await fontManager.addFaceShard('DirectRefShard', 'Regular', latin.slice(0), 1)
      const localEditor = createEditor({ graph: makeGraph('DirectRefShard') })
      localEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

      expect(session.readPixels()).toEqual(await renderLocalSceneRGBA(ck, localEditor, 240, 64))

      const acksBefore = session.acks.length
      await sourceFonts.markLoadedAhead('LoopbackShard', 'Regular', smallCaps, 0)
      await session.waitSettled('markLoadedAhead redraw', acksBefore + 1)

      await fontManager.markLoadedAhead('DirectRefShard', 'Regular', smallCaps.slice(0), 0)
      expect(session.readPixels()).toEqual(await renderLocalSceneRGBA(ck, localEditor, 240, 64))

      expect(latin.byteLength).toBeGreaterThan(0)
      expect(arabic.byteLength).toBeGreaterThan(0)
      expect(smallCaps.byteLength).toBeGreaterThan(0)
    } finally {
      session.dispose()
    }
  })

  test('replicates replaced faces (both live and on late replay) keeping old file as fallback only', async () => {
    const sourceFonts = new FontManager()
    sourceFonts.setOnlineFontProviders({})
    const arabic = loadFixtureFont('NotoNaskhArabic-Regular.ttf')
    const smallCaps = loadFixtureFont('SmallCapsTest.ttf')

    expect(fontManager.isLoaded('LoopbackReplaced')).toBe(false)
    await sourceFonts.markLoaded('LoopbackReplaced', 'Regular', arabic, 'cache')

    const makeGraph = (family: string) => {
      const graph = new SceneGraph()
      const page = graph.getPages()[0]
      graph.createNode('TEXT', page.id, {
        x: 8,
        y: 12,
        width: 220,
        height: 40,
        text: 'abc مرحبا',
        fontFamily: family,
        fontWeight: 400,
        fontSize: 22,
        fills: [colorToFill({ r: 0.1, g: 0.1, b: 0.1, a: 1 })]
      })
      return graph
    }

    const workerEditor = createEditor({ graph: makeGraph('LoopbackReplaced') })
    workerEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    const session = await mountFontLoopback({
      ck,
      editor: workerEditor,
      sourceFonts,
      width: 240,
      height: 64
    })
    try {
      session.controller.sendFrame(240, 64, 1)
      await session.waitSettled('pre-replacement frame', 1)
      const beforePixels = session.readPixels()

      const acksBefore = session.acks.length
      await sourceFonts.markLoaded('LoopbackReplaced', 'Regular', smallCaps, 'registered')
      await session.waitSettled('post-replacement autonomous redraw', acksBefore + 1)
      const afterPixels = session.readPixels()
      expect(afterPixels).not.toEqual(beforePixels)

      await fontManager.markLoaded('DirectRefReplaced', 'Regular', arabic.slice(0), 'cache')
      await fontManager.markLoaded('DirectRefReplaced', 'Regular', smallCaps.slice(0), 'registered')
      const localEditor = createEditor({ graph: makeGraph('DirectRefReplaced') })
      localEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

      const localPixels = await renderLocalSceneRGBA(ck, localEditor, 240, 64)
      expect(afterPixels).toEqual(localPixels)

      const replaySession = await mountFontLoopback({
        ck,
        editor: workerEditor,
        sourceFonts,
        width: 240,
        height: 64,
        documentId: 'doc-replaced-replay',
        surfaceId: 'surface-replaced-replay'
      })
      try {
        replaySession.controller.sendFrame(240, 64, 1)
        await replaySession.waitSettled('late replay replaced-face frame', 1)
        expect(replaySession.readPixels()).toEqual(localPixels)
      } finally {
        replaySession.dispose()
      }
    } finally {
      session.dispose()
    }
  })

  test('invalidates only text layers affected by a replicated family, script fallback, or emoji font', () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const rect = graph.createNode('RECTANGLE', page.id, { width: 40, height: 40 })
    const customText = graph.createNode('TEXT', page.id, {
      text: 'Title',
      fontFamily: 'BrandSans'
    })
    const otherText = graph.createNode('TEXT', page.id, {
      text: 'Body',
      fontFamily: 'OtherSans'
    })
    const emojiText = graph.createNode('TEXT', page.id, {
      text: 'Party 🎉',
      fontFamily: 'OtherSans'
    })
    const cjkText = graph.createNode('TEXT', page.id, {
      text: '漢字',
      fontFamily: 'OtherSans'
    })

    const fonts = new FontManager()
    expect(
      findAffectedTextNodeIds(graph, fonts, {
        changed: true,
        families: ['BrandSans'],
        cjkFallbacksChanged: false,
        arabicFallbacksChanged: false
      })
    ).toEqual([customText.id])

    expect(
      findAffectedTextNodeIds(graph, fonts, {
        changed: true,
        families: [NOTO_COLOR_EMOJI_FAMILY],
        cjkFallbacksChanged: false,
        arabicFallbacksChanged: false
      })
    ).toEqual([emojiText.id])

    expect(
      findAffectedTextNodeIds(graph, fonts, {
        changed: true,
        families: [],
        cjkFallbacksChanged: true,
        arabicFallbacksChanged: false
      })
    ).toEqual([cjkText.id])

    expect(rect.id).toBeTruthy()
    expect(otherText.id).toBeTruthy()
  })

  test('hides font-blocked text nodes across initial snapshot, double holds, and live blocks, then redraws on unblock with zero fallback flash', async () => {
    const sourceFonts = new FontManager()
    sourceFonts.setOnlineFontProviders({})
    const smallCaps = loadFixtureFont('SmallCapsTest.ttf')

    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const text = graph.createNode('TEXT', page.id, {
      x: 10,
      y: 12,
      width: 160,
      height: 36,
      text: 'Hidden',
      fontFamily: 'LoopbackBlocked',
      fontWeight: 400,
      fontSize: 22,
      fills: [colorToFill({ r: 0.05, g: 0.05, b: 0.05, a: 1 })]
    })

    sourceFonts.blockNodesUntilFontsResolve(graph, [text.id])
    sourceFonts.blockNodesUntilFontsResolve(graph, [text.id])

    const editor = createEditor({ graph })
    editor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    const session = await mountFontLoopback({
      ck,
      editor,
      sourceFonts,
      width: 180,
      height: 60
    })
    try {
      session.controller.sendFrame(180, 60, 1)
      await session.waitSettled('initial blocked frame', 1)

      const blankEditor = createEditor({ graph: new SceneGraph() })
      blankEditor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }
      const blankPixels = await renderLocalSceneRGBA(ck, blankEditor, 180, 60)
      expect(session.readPixels()).toEqual(blankPixels)

      sourceFonts.unblockNodes(graph, [text.id])
      await sleep(SETTLE_PAUSE_MS)
      expect(session.readPixels()).toEqual(blankPixels)

      await sourceFonts.markLoaded('LoopbackBlocked', 'Regular', smallCaps, 'registered')
      const acksBeforeUnblock = session.acks.length
      sourceFonts.unblockNodes(graph, [text.id])
      await session.waitSettled('unblocked redraw in real font', acksBeforeUnblock + 1)

      const revealedPixels = session.readPixels()
      expect(revealedPixels).not.toEqual(blankPixels)
      expect(revealedPixels).toEqual(await renderLocalSceneRGBA(ck, editor, 180, 60))

      const acksBeforeReblock = session.acks.length
      sourceFonts.blockNodesUntilFontsResolve(graph, [text.id])
      await session.waitSettled('live re-block hides node', acksBeforeReblock + 1)
      expect(session.readPixels()).toEqual(blankPixels)
    } finally {
      session.dispose()
    }
  })
})
