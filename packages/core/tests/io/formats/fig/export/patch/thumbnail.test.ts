import { describe, expect, setDefaultTimeout, test } from 'bun:test'

import { landingPage, open } from '#core-tests/helpers/fig/archive'
import { buttonSetFixture, layerNamed, pageNamed } from '#core-tests/helpers/fig/patch'

import { withOffscreenRenderer } from '@open-pencil/core/canvas'
import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { SceneGraph } from '@open-pencil/scene-graph'
import { createComponentPropertyId } from '@open-pencil/scene-graph/components'
import type { Rect } from '@open-pencil/scene-graph/primitives'
import { setDocumentThumbnail } from '@open-pencil/scene-graph/thumbnail'
import { expectDefined } from '@open-pencil/test-support/assert'
import { readArchiveMeta } from '@open-pencil/test-support/fig/meta'

import { hasPendingReaderPages } from '#core/kiwi/fig/session/document-state'

setDefaultTimeout(60_000)

function libraryCardFixture() {
  const graph = new SceneGraph()
  const library = graph.getPages()[0]
  library.name = 'Library'
  const card = graph.createNode('COMPONENT', library.id, {
    name: 'Card',
    width: 200,
    height: 120
  })
  graph.createNode('RECTANGLE', card.id, {
    name: 'Body',
    width: 160,
    height: 80,
    fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }]
  })
  return { graph, card }
}

async function expectPendingThumbnailRedrawnOnBodyOpacity(saved: Uint8Array, expectedCoords: Rect) {
  const original = readArchiveMeta(saved)
  expect(original.thumbnailSize.width).toBeGreaterThan(1)
  expect(original.meta.client_meta.render_coordinates).toEqual(expectedCoords)

  const reopened = await open(saved)
  reopened.updateNode(layerNamed(reopened, 'Body').id, { opacity: 0.25 })

  const updated = await exportFigFile(reopened, {
    renderHeadlessThumbnail: true,
    documentName: 'Kit'
  })
  const updatedArchive = readArchiveMeta(updated)
  expect(updatedArchive.thumbnailSize.width).toBeGreaterThan(1)
  expect(updatedArchive.meta.client_meta.render_coordinates).toEqual(expectedCoords)
  expect(updatedArchive.thumbnailPNG).not.toEqual(original.thumbnailPNG)
}

describe('patched .fig archive thumbnail reuse', () => {
  test('editing a non-thumbnail page reuses the archive thumbnail without re-rendering', async () => {
    const { graph, pageId } = landingPage()
    const second = graph.addPage('Details')
    const detail = graph.createNode('RECTANGLE', second.id, {
      name: 'Detail',
      width: 100,
      height: 50
    })
    const saved = await exportFigFile(graph, {
      pageId,
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    const reopened = await parseFigFile(saved.slice().buffer, { populate: 'all' })
    const reopenedDetail = layerNamed(reopened, detail.name)
    reopened.updateNode(reopenedDetail.id, { name: 'Detail updated' })

    const ck = await getCanvasKit()
    let rendered = 0
    await withOffscreenRenderer(ck, async (renderer) => {
      renderer.renderSceneToCanvas = () => {
        rendered += 1
      }
      const patched = await exportFigFile(reopened, {
        ck,
        renderer,
        documentName: 'Landing v2'
      })
      expect(rendered).toBe(0)
      const original = readArchiveMeta(saved)
      const updated = readArchiveMeta(patched)
      expect(updated.meta.file_name).toBe('Landing v2')
      expect(updated.meta.client_meta).toEqual(original.meta.client_meta)
      expect(updated.thumbnailPNG).toEqual(original.thumbnailPNG)

      // Deleting a top-level layer on a non-thumbnail page also keeps the archive thumbnail.
      reopened.deleteNode(reopenedDetail.id)
      const afterDelete = await exportFigFile(reopened, {
        ck,
        renderer,
        documentName: 'Landing v2'
      })
      expect(rendered).toBe(0)
      expect(readArchiveMeta(afterDelete).thumbnailPNG).toEqual(original.thumbnailPNG)
    })
  })

  test('deleting or reparenting a Set as thumbnail frame on another page re-renders the thumbnail', async () => {
    const { graph, pageId } = landingPage()
    const second = graph.addPage('Details')
    const cover = graph.createNode('FRAME', second.id, {
      name: 'Cover',
      x: 10,
      y: 20,
      width: 200,
      height: 100
    })
    const wrapper = graph.createNode('FRAME', second.id, {
      name: 'Wrapper',
      x: 300,
      y: 20,
      width: 250,
      height: 150
    })
    setDocumentThumbnail(graph, cover.id)
    const saved = await exportFigFile(graph, {
      pageId,
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    expect(readArchiveMeta(saved).meta.client_meta.render_coordinates).toEqual({
      x: 10,
      y: 20,
      width: 200,
      height: 100
    })

    // Reparenting the thumbnail frame into another frame disqualifies it without touching rootId.
    const forReparent = await parseFigFile(saved.slice().buffer, { populate: 'all' })
    forReparent.reparentNode(
      layerNamed(forReparent, cover.name).id,
      layerNamed(forReparent, wrapper.name).id
    )
    const afterReparent = await exportFigFile(forReparent, {
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    expect(readArchiveMeta(afterReparent).meta.client_meta.render_coordinates).toEqual({
      x: 49,
      y: 3,
      width: 345,
      height: 308
    })

    // Deleting the thumbnail frame on a non-default page also invalidates the saved preview.
    const forDelete = await parseFigFile(saved.slice().buffer, { populate: 'all' })
    forDelete.deleteNode(layerNamed(forDelete, cover.name).id)
    const afterDelete = await exportFigFile(forDelete, {
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    expect(readArchiveMeta(afterDelete).meta.client_meta.render_coordinates).toEqual({
      x: 49,
      y: 3,
      width: 345,
      height: 308
    })
  })

  test('neutral component edit hydrates a pending Cover page before re-rendering its thumbnail', async () => {
    const { graph, card } = libraryCardFixture()
    const cover = graph.addPage('Cover')
    expectDefined(
      graph.createInstance(card.id, cover.id, { name: 'Cover card', x: 24, y: 16 }),
      'cover instance'
    )
    const saved = await exportFigFile(graph, {
      renderHeadlessThumbnail: true,
      documentName: 'Kit'
    })
    await expectPendingThumbnailRedrawnOnBodyOpacity(saved, {
      x: 24,
      y: 16,
      width: 200,
      height: 120
    })
  })

  test('saving without a thumbnail renderer skips hydrating a pending Cover page', async () => {
    const { graph, card } = libraryCardFixture()
    const cover = graph.addPage('Cover')
    expectDefined(
      graph.createInstance(card.id, cover.id, { name: 'Cover card', x: 24, y: 16 }),
      'cover instance'
    )
    const saved = await exportFigFile(graph, {
      renderHeadlessThumbnail: true,
      documentName: 'Kit'
    })

    const reopened = await open(saved)
    expect(hasPendingReaderPages(reopened)).toBe(true)
    reopened.updateNode(layerNamed(reopened, 'Body').id, { opacity: 0.25 })

    // No `ck`/`renderer` and no `renderHeadlessThumbnail` (e.g. crash-recovery save).
    const recovery = await exportFigFile(reopened, { documentName: 'Kit' })
    expect(hasPendingReaderPages(reopened)).toBe(true)
    expect(readArchiveMeta(recovery).thumbnailSize).toEqual({ width: 1, height: 1 })
  })

  test('reparenting a layer out of a component used on the thumbnail page re-renders the thumbnail', async () => {
    const { graph, card } = libraryCardFixture()
    const cover = graph.addPage('Cover')
    expectDefined(graph.createInstance(card.id, cover.id, { name: 'Cover card' }), 'cover instance')
    const saved = await exportFigFile(graph, {
      renderHeadlessThumbnail: true,
      documentName: 'Kit'
    })

    const reopened = await parseFigFile(saved.slice().buffer, { populate: 'all' })
    reopened.reparentNode(layerNamed(reopened, 'Body').id, pageNamed(reopened, 'Library').id)

    const ck = await getCanvasKit()
    let rendered = 0
    await withOffscreenRenderer(ck, async (renderer) => {
      renderer.renderSceneToCanvas = () => {
        rendered += 1
      }
      await exportFigFile(reopened, { ck, renderer, documentName: 'Kit' })
    })
    expect(rendered).toBeGreaterThan(0)
  })

  test('neutral component edit detects and hydrates an unloaded Set as thumbnail page', async () => {
    const { graph, card } = libraryCardFixture()
    const showcase = graph.addPage('Showcase')
    const hero = graph.createNode('FRAME', showcase.id, {
      name: 'Hero',
      x: 12,
      y: 18,
      width: 240,
      height: 160
    })
    expectDefined(
      graph.createInstance(card.id, hero.id, { name: 'Hero card', x: 20, y: 20 }),
      'hero instance'
    )
    setDocumentThumbnail(graph, hero.id)
    const saved = await exportFigFile(graph, {
      renderHeadlessThumbnail: true,
      documentName: 'Kit'
    })
    await expectPendingThumbnailRedrawnOnBodyOpacity(saved, {
      x: 12,
      y: 18,
      width: 240,
      height: 160
    })
  })

  test('deleting a Set as thumbnail frame on a loaded page hydrates a pending Cover fallback page', async () => {
    const graph = new SceneGraph()
    const work = graph.getPages()[0]
    work.name = 'Work'
    const hero = graph.createNode('FRAME', work.id, {
      name: 'Hero',
      x: 10,
      y: 20,
      width: 200,
      height: 100
    })
    const cover = graph.addPage('Cover')
    graph.createNode('FRAME', cover.id, {
      name: 'Cover art',
      x: 50,
      y: 60,
      width: 800,
      height: 400
    })
    setDocumentThumbnail(graph, hero.id)
    const saved = await exportFigFile(graph, {
      renderHeadlessThumbnail: true,
      documentName: 'Deck'
    })
    expect(readArchiveMeta(saved).meta.client_meta.render_coordinates).toEqual({
      x: 10,
      y: 20,
      width: 200,
      height: 100
    })

    // Only Work loads; Cover stays pending. Deleting Hero must hydrate Cover and render it.
    const reopened = await open(saved)
    reopened.deleteNode(layerNamed(reopened, 'Hero').id)

    const updated = await exportFigFile(reopened, {
      renderHeadlessThumbnail: true,
      documentName: 'Deck'
    })
    const updatedArchive = readArchiveMeta(updated)
    expect(updatedArchive.thumbnailSize.width).toBeGreaterThan(1)
    expect(updatedArchive.meta.client_meta.render_coordinates).toEqual({
      x: 50,
      y: 60,
      width: 800,
      height: 400
    })
  })

  test('editing the fallback page redraws when a previously disqualified Set as thumbnail sits on an unloaded page', async () => {
    const { graph, pageId } = landingPage()
    const second = graph.addPage('Details')
    const cover = graph.createNode('FRAME', second.id, {
      name: 'Cover',
      x: 10,
      y: 20,
      width: 200,
      height: 100
    })
    const wrapper = graph.createNode('FRAME', second.id, {
      name: 'Wrapper',
      x: 300,
      y: 20,
      width: 250,
      height: 150
    })
    setDocumentThumbnail(graph, cover.id)
    // Disqualify the thumbnail frame before saving so the fallback page becomes the thumbnail while
    // `root.pluginData.thumbnail` still points at the nested frame on page 2.
    graph.reparentNode(cover.id, wrapper.id)
    const saved = await exportFigFile(graph, {
      pageId,
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    expect(readArchiveMeta(saved).meta.client_meta.render_coordinates).toEqual({
      x: 49,
      y: 3,
      width: 345,
      height: 308
    })

    // Reopen with only page 1 loaded (page 2 pending), move the card on page 1, and save.
    const reopened = await open(saved)
    const [card] = reopened.getChildren(reopened.getPages()[0].id)
    reopened.updateNode(card.id, { x: 120, y: 40 })

    const updated = await exportFigFile(reopened, {
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    expect(readArchiveMeta(updated).meta.client_meta.render_coordinates).toEqual({
      x: 120,
      y: 40,
      width: 345,
      height: 308
    })

    // Requesting a non-default page explicitly must also redraw instead of keeping the old fallback.
    const third = graph.addPage('Other')
    graph.createNode('RECTANGLE', third.id, {
      name: 'Other box',
      x: 5,
      y: 6,
      width: 90,
      height: 70
    })
    const savedThree = await exportFigFile(graph, {
      pageId,
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    const reopenedThree = await open(savedThree)
    const [cardThree] = reopenedThree.getChildren(reopenedThree.getPages()[0].id)
    reopenedThree.updateNode(cardThree.id, { name: 'Card edited' })
    const redrawnOther = await exportFigFile(reopenedThree, {
      pageId: pageNamed(reopenedThree, 'Other').id,
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    expect(readArchiveMeta(redrawnOther).meta.client_meta.render_coordinates).toEqual({
      x: 5,
      y: 6,
      width: 90,
      height: 70
    })
  })

  test('editing a component set invalidates and redraws an unloaded Cover page using its variant', async () => {
    const { graph, variant } = buttonSetFixture()
    const cover = graph.addPage('Cover')
    expectDefined(
      graph.createInstance(variant.id, cover.id, { name: 'Cover button', x: 16, y: 12 }),
      'cover variant instance'
    )
    const saved = await exportFigFile(graph, {
      renderHeadlessThumbnail: true,
      documentName: 'Kit'
    })

    const reopened = await open(saved)
    const reopenedSet = layerNamed(reopened, 'Buttons')
    reopened.updateNode(reopenedSet.id, {
      componentPropertyDefinitions: [
        ...reopenedSet.componentPropertyDefinitions,
        {
          id: createComponentPropertyId(),
          name: 'Show icon',
          type: 'BOOLEAN',
          defaultValue: 'true'
        }
      ]
    })

    const ck = await getCanvasKit()
    let rendered = 0
    await withOffscreenRenderer(ck, async (renderer) => {
      renderer.renderSceneToCanvas = () => {
        rendered += 1
      }
      await exportFigFile(reopened, { ck, renderer, documentName: 'Kit' })
    })
    expect(rendered).toBeGreaterThan(0)
  })
})
