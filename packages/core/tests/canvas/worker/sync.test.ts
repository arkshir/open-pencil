import { describe, expect, test } from 'bun:test'

import {
  flushMicrotasks,
  imageFill,
  makeSolidPNG,
  openParityHarness,
  PARITY_DPR,
  PARITY_HEIGHT,
  PARITY_WIDTH,
  waitForCondition
} from '#core-tests/helpers/canvas/parity-harness'
import { readSurfaceRGBA } from '#core-tests/helpers/canvas/worker-loopback'
import { noop } from 'es-toolkit'

import { SceneGraph } from '@open-pencil/scene-graph'
import { colorToFill } from '@open-pencil/scene-graph/color'
import { createDeferred } from '@open-pencil/std/async'
import { expectDefined } from '@open-pencil/test-support/assert'

import type { ImagePreview, ImagePreviewDecoder } from '#core/canvas'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'

const ck = await getCanvasKit()

describe('canvas worker variables, batching, image deduplication, and preview decoding', () => {
  test('syncs variable, collection, and document settings deltas with pixel parity', async () => {
    const editor = createEditor()
    const page = editor.graph.getPages()[0]
    const rect = editor.graph.createNode('RECTANGLE', page.id, {
      x: 20,
      y: 20,
      width: 60,
      height: 48,
      fills: [colorToFill({ r: 0.2, g: 0.3, b: 0.8, a: 1 })]
    })
    const harness = await openParityHarness(ck, editor)

    try {
      await harness.settleAndAssertParity('before variables')

      const col = editor.graph.createCollection('Theme')
      const modeId = col.defaultModeId
      const brand = editor.graph.createVariable('brand', 'COLOR', col.id, {
        r: 0.1,
        g: 0.75,
        b: 0.35,
        a: 1
      })
      const boxWidth = editor.graph.createVariable('width', 'FLOAT', col.id, 96)
      editor.graph.bindVariable(rect.id, 'fills/0/color', brand.id)
      editor.graph.bindVariable(rect.id, 'width', boxWidth.id)
      editor.refreshVariables({ variables: [brand.id, boxWidth.id] })
      await harness.settleAndAssertParity('variables bound')

      editor.updateVariableValue(brand.id, modeId, { r: 0.92, g: 0.25, b: 0.15, a: 1 })
      editor.updateVariableValue(boxWidth.id, modeId, 118)
      await harness.settleAndAssertParity('variables updated')

      editor.undoAction()
      await harness.settleAndAssertParity('variable width undone')

      editor.setDocumentColorSpace('display-p3')
      editor.setDocumentKind('board')
      await flushMicrotasks()
      await harness.settleAndAssertParity('document settings changed')

      const settingsDeltas = harness
        .commandsOfType('apply-delta')
        .filter((entry) => entry.command.delta.settings !== undefined)
      expect(settingsDeltas.at(-1)?.command.delta.settings).toMatchObject({
        colorSpace: 'display-p3',
        kind: 'board'
      })

      editor.graph.removeVariable(brand.id)
      editor.graph.removeCollection(col.id)
      await flushMicrotasks()
      const allVarEntries = harness
        .commandsOfType('apply-delta')
        .flatMap((entry) => entry.command.delta.variables)
      const allColEntries = harness
        .commandsOfType('apply-delta')
        .flatMap((entry) => entry.command.delta.collections)
      expect(allVarEntries.some(([id, value]) => id === brand.id && value !== null)).toBe(true)
      expect(allVarEntries.some(([id, value]) => id === brand.id && value === null)).toBe(true)
      expect(allColEntries.some(([id, value]) => id === col.id && value === null)).toBe(true)
      expect(harness.commandsOfType('set-document')).toHaveLength(1)
    } finally {
      harness.dispose()
    }
  })

  test('coalesces rapid layout and import passes into a single microtask delta batch', async () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const boxA = graph.createNode('RECTANGLE', page.id, {
      x: 4,
      y: 4,
      width: 24,
      height: 24,
      fills: [colorToFill({ r: 0.2, g: 0.5, b: 0.9, a: 1 })]
    })
    const boxB = graph.createNode('RECTANGLE', page.id, {
      x: 4,
      y: 36,
      width: 24,
      height: 24,
      fills: [colorToFill({ r: 0.9, g: 0.4, b: 0.2, a: 1 })]
    })
    const editor = createEditor({ graph })
    const harness = await openParityHarness(ck, editor)

    try {
      await harness.settleAndAssertParity('initial layout scene')
      const beforeLayout = harness.commandsOfType('apply-delta').length

      graph.withLayoutMutations(() => {
        for (let step = 1; step <= 8; step++) {
          graph.updateNode(boxA.id, { x: step * 10, width: 24 + step })
          graph.updateNode(boxB.id, { x: step * 6, height: 24 + step })
        }
      })
      await flushMicrotasks()
      expect(harness.commandsOfType('apply-delta').length - beforeLayout).toBe(1)
      await harness.settleAndAssertParity('after layout batch')

      const beforeImport = harness.commandsOfType('apply-delta').length
      graph.applyImportedStateDuring(() => {
        for (let i = 0; i < 6; i++) {
          graph.createNode('RECTANGLE', page.id, {
            x: 8 + i * 22,
            y: 84,
            width: 16,
            height: 16,
            fills: [colorToFill({ r: 0.1 * i, g: 0.7, b: 0.4, a: 1 })]
          })
        }
      })
      await flushMicrotasks()
      expect(harness.commandsOfType('apply-delta').length - beforeImport).toBe(1)
      await harness.settleAndAssertParity('after import batch')

      graph.applyDerivedLayoutDuring(() => {
        graph.updateNode(boxA.id, { y: 12 })
      })
      await harness.settleAndAssertParity('after derived layout')
      expect(harness.commandsOfType('set-document')).toHaveLength(1)
    } finally {
      harness.dispose()
    }
  })

  test('deduplicates image transfers, handles same-hash overwrites and pruning, and never detaches main-thread buffers', async () => {
    const greenPNG = makeSolidPNG(ck, { r: 0.1, g: 0.85, b: 0.2, a: 1 })
    const greenBackup = greenPNG.slice()
    const bluePNG = makeSolidPNG(ck, { r: 0.15, g: 0.3, b: 0.95, a: 1 })
    const blueBackup = bluePNG.slice()
    const magentaPNG = makeSolidPNG(ck, { r: 0.92, g: 0.15, b: 0.75, a: 1 })
    const magentaBackup = magentaPNG.slice()

    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    graph.images.set('img-initial', greenPNG)
    const first = graph.createNode('RECTANGLE', page.id, {
      x: 10,
      y: 12,
      width: 40,
      height: 40,
      fills: [imageFill('img-initial')]
    })
    const editor = createEditor({ graph })
    editor.state.pageColor = { r: 0.95, g: 0.95, b: 0.95, a: 1 }
    const harness = await openParityHarness(ck, editor)

    try {
      await harness.settleAndAssertParity('initial image')
      expect(greenPNG).toEqual(greenBackup)

      // Adding a new hash transfers it exactly once without detaching main-thread bytes.
      const beforeAdd = harness.commandsOfType('apply-delta').length
      graph.images.set('img-added', bluePNG)
      const second = graph.createNode('RECTANGLE', page.id, {
        x: 60,
        y: 12,
        width: 40,
        height: 40,
        fills: [imageFill('img-added')]
      })
      await harness.settleAndAssertParity('added image')
      const addDeltas = harness.commandsOfType('apply-delta').slice(beforeAdd)
      expect(addDeltas).toHaveLength(1)
      expect(addDeltas[0].transferCount).toBe(1)
      expect(addDeltas[0].command.delta.images.map(([hash]) => hash)).toEqual(['img-added'])
      expect(bluePNG).toEqual(blueBackup)

      // Unrelated edit and second node reusing the same hash transfer zero image buffers.
      const beforeReuse = harness.commandsOfType('apply-delta').length
      graph.updateNode(first.id, { y: 20 })
      graph.createNode('RECTANGLE', page.id, {
        x: 110,
        y: 12,
        width: 36,
        height: 36,
        fills: [imageFill('img-added')]
      })
      await harness.settleAndAssertParity('reused image hash')
      const reuseDeltas = harness.commandsOfType('apply-delta').slice(beforeReuse)
      expect(reuseDeltas.every((entry) => entry.transferCount === 0)).toBe(true)
      expect(reuseDeltas.every((entry) => entry.command.delta.images.length === 0)).toBe(true)

      // Overwrite bytes under existing hash (as shader/mesh frames do) + forgetImage.
      const beforeOverwrite = harness.commandsOfType('apply-delta').length
      graph.images.set('img-added', magentaPNG)
      harness.controller.remoteRenderer.forgetImage('img-added')
      const afterOverwrite = await harness.settleAndAssertParity('overwritten image hash')
      const overwriteDeltas = harness.commandsOfType('apply-delta').slice(beforeOverwrite)
      expect(overwriteDeltas.some((entry) => entry.transferCount === 1)).toBe(true)
      expect(
        overwriteDeltas.some((entry) => entry.command.delta.forgottenImages.includes('img-added'))
      ).toBe(true)
      expect(magentaPNG).toEqual(magentaBackup)

      // Same-hash overwrite without explicit forgetImage (detected via Uint8Array reference identity).
      const yellowPNG = makeSolidPNG(ck, { r: 0.95, g: 0.85, b: 0.1, a: 1 })
      const yellowBackup = yellowPNG.slice()
      graph.images.set('img-added', yellowPNG)
      const afterRefOverwrite = await harness.settleAndAssertParity('reference-diff overwrite')
      expect(afterRefOverwrite).not.toEqual(afterOverwrite)
      expect(yellowPNG).toEqual(yellowBackup)

      // In-place mutation of the same Uint8Array instance signaled via forgetImage re-transfers.
      const beforeInPlace = harness.commandsOfType('apply-delta').length
      const mutablePNG = makeSolidPNG(ck, { r: 0.95, g: 0.85, b: 0.1, a: 1 })
      graph.images.set('img-added', mutablePNG)
      await harness.settleAndAssertParity('seeded mutable png')
      const replacementBytes = makeSolidPNG(ck, { r: 0.4, g: 0.1, b: 0.9, a: 1 })
      if (replacementBytes.byteLength === mutablePNG.byteLength) mutablePNG.set(replacementBytes)
      harness.controller.remoteRenderer.forgetImage('img-added')
      await harness.settleAndAssertParity('in-place forgotten overwrite')
      expect(
        harness
          .commandsOfType('apply-delta')
          .slice(beforeInPlace)
          .some((entry) => entry.command.delta.forgottenImages.includes('img-added'))
      ).toBe(true)

      // Deleting an image hash prunes it from the mirrored graph and drops decoded pixels.
      const beforeDelete = harness.commandsOfType('apply-delta').length
      graph.images.delete('img-added')
      graph.updateNode(second.id, { opacity: 0.99 })
      await harness.settleAndAssertParity('deleted image hash')
      const deleteDeltas = harness.commandsOfType('apply-delta').slice(beforeDelete)
      expect(
        deleteDeltas.some((entry) => entry.command.delta.removedImages.includes('img-added'))
      ).toBe(true)
      expect(harness.commandsOfType('set-document')).toHaveLength(1)

      // graph:replaced resets and prunes old hashes cleanly without detaching new graph bytes.
      const nextGraph = new SceneGraph()
      const nextPage = nextGraph.getPages()[0]
      const cyanPNG = makeSolidPNG(ck, { r: 0.1, g: 0.8, b: 0.9, a: 1 })
      const cyanBackup = cyanPNG.slice()
      nextGraph.images.set('img-next', cyanPNG)
      nextGraph.createNode('RECTANGLE', nextPage.id, {
        x: 20,
        y: 20,
        width: 50,
        height: 50,
        fills: [imageFill('img-next')]
      })
      editor.replaceGraph(nextGraph)
      await harness.settleAndAssertParity('graph replaced with fresh image')
      expect(cyanPNG).toEqual(cyanBackup)
      expect(harness.commandsOfType('set-document')).toHaveLength(2)
    } finally {
      harness.dispose()
    }
  })

  test('decodes downsampled image previews directly inside the worker and repaints autonomously when ready', async () => {
    const fullRedPNG = makeSolidPNG(ck, { r: 0.9, g: 0.1, b: 0.1, a: 1 }, 16)
    const previewCyanPNG = makeSolidPNG(ck, { r: 0.1, g: 0.85, b: 0.9, a: 1 }, 8)

    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const filler = new Uint8Array([1])
    for (let i = 0; i < 129; i++) graph.images.set(`filler-${i}`, filler)
    graph.images.set('hero', fullRedPNG)
    graph.createNode('RECTANGLE', page.id, {
      x: 16,
      y: 16,
      width: 64,
      height: 64,
      fills: [imageFill('hero')]
    })

    const editor = createEditor({ graph })
    editor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    const decodedRequests: Array<{ byteLength: number; edge: number }> = []
    const decodeGate = createDeferred<ImagePreview>()
    const decoder: ImagePreviewDecoder = {
      decode(source, edge) {
        decodedRequests.push({ byteLength: source.byteLength, edge })
        return decodeGate.promise
      },
      destroy: noop
    }

    const harness = await openParityHarness(ck, editor, {
      createImagePreviewDecoder: () => decoder
    })

    try {
      harness.controller.sendFrame(PARITY_WIDTH, PARITY_HEIGHT, PARITY_DPR)
      await waitForCondition(() => decodedRequests.length === 1, 'worker preview decode requested')
      expect(decodedRequests[0].byteLength).toBe(fullRedPNG.byteLength)
      expect(decodedRequests[0].edge).toBe(128)
      const ackCountBeforeDecode = harness.acks.length

      decodeGate.resolve({
        bytes: previewCyanPNG.slice() as Uint8Array<ArrayBuffer>,
        originalWidth: 16,
        originalHeight: 16
      })
      await waitForCondition(
        () =>
          harness.acks.length > ackCountBeforeDecode &&
          harness.controller.remoteRenderer.tiledSceneCovered &&
          !harness.controller.remoteRenderer.tiledScenePending,
        'autonomous worker repaint after preview decode'
      )

      const pixels = readSurfaceRGBA(
        ck,
        expectDefined(harness.surfaces.getLatestSurface(), 'preview worker surface'),
        PARITY_WIDTH,
        PARITY_HEIGHT
      )
      const centerOffset = (48 * PARITY_WIDTH + 48) * 4
      expect(pixels[centerOffset]).toBeLessThan(60)
      expect(pixels[centerOffset + 1]).toBeGreaterThan(180)
      expect(pixels[centerOffset + 2]).toBeGreaterThan(190)
      expect(pixels[centerOffset + 3]).toBe(255)
    } finally {
      harness.dispose()
    }
  })

  test('auto-installs the default browser/worker preview decoder when OffscreenCanvas and createImageBitmap exist', async () => {
    const fullRedPNG = makeSolidPNG(ck, { r: 0.9, g: 0.1, b: 0.1, a: 1 }, 16)
    const previewGreenPNG = makeSolidPNG(ck, { r: 0.1, g: 0.9, b: 0.25, a: 1 }, 8)
    const prevBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap')
    const prevOffscreen = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas')
    let bitmapCalls = 0
    let offscreenCalls = 0

    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: () => {
        bitmapCalls++
        return Promise.resolve({ width: 16, height: 16, close: noop })
      }
    })
    Object.defineProperty(globalThis, 'OffscreenCanvas', {
      configurable: true,
      value: class StubOffscreenCanvas {
        constructor(
          readonly width: number,
          readonly height: number
        ) {
          offscreenCalls++
        }
        getContext() {
          return { drawImage: noop }
        }
        convertToBlob() {
          return Promise.resolve(new Blob([previewGreenPNG.slice()]))
        }
      }
    })

    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const filler = new Uint8Array([1])
    for (let i = 0; i < 129; i++) graph.images.set(`filler-${i}`, filler)
    graph.images.set('hero', fullRedPNG)
    graph.createNode('RECTANGLE', page.id, {
      x: 16,
      y: 16,
      width: 64,
      height: 64,
      fills: [imageFill('hero')]
    })
    const editor = createEditor({ graph })
    editor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }

    const harness = await openParityHarness(ck, editor)
    try {
      harness.controller.sendFrame(PARITY_WIDTH, PARITY_HEIGHT, PARITY_DPR)
      await waitForCondition(
        () =>
          offscreenCalls >= 1 &&
          harness.acks.length >= 2 &&
          harness.controller.remoteRenderer.tiledSceneCovered &&
          !harness.controller.remoteRenderer.tiledScenePending,
        'default worker image preview decode and repaint'
      )
      expect(bitmapCalls).toBeGreaterThanOrEqual(1)
      const pixels = readSurfaceRGBA(
        ck,
        expectDefined(harness.surfaces.getLatestSurface(), 'default preview worker surface'),
        PARITY_WIDTH,
        PARITY_HEIGHT
      )
      const centerOffset = (48 * PARITY_WIDTH + 48) * 4
      expect(pixels[centerOffset]).toBeLessThan(60)
      expect(pixels[centerOffset + 1]).toBeGreaterThan(190)
      expect(pixels[centerOffset + 2]).toBeLessThan(100)
      expect(pixels[centerOffset + 3]).toBe(255)
    } finally {
      harness.dispose()
      if (prevBitmap) Object.defineProperty(globalThis, 'createImageBitmap', prevBitmap)
      else Reflect.deleteProperty(globalThis, 'createImageBitmap')
      if (prevOffscreen) Object.defineProperty(globalThis, 'OffscreenCanvas', prevOffscreen)
      else Reflect.deleteProperty(globalThis, 'OffscreenCanvas')
    }
  })
})
