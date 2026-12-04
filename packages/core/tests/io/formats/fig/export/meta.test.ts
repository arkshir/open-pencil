import { describe, expect, setDefaultTimeout, test } from 'bun:test'

import { omit } from 'es-toolkit'
import { unzipSync } from 'fflate'
import * as v from 'valibot'

import { withOffscreenRenderer } from '@open-pencil/core/canvas'
import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { FigmaAPI } from '@open-pencil/core/figma-api'
import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { parseFigBuffer, readFigArchiveMeta } from '@open-pencil/fig'
import { SceneGraph } from '@open-pencil/scene-graph'
import { imageSize } from '@open-pencil/scene-graph/images'
import { documentThumbnail, setDocumentThumbnail } from '@open-pencil/scene-graph/thumbnail'
import { expectDefined } from '@open-pencil/test-support/assert'

setDefaultTimeout(60_000)

// The float32 values the canvas record stores for rgb(0.2, 0.4, 0.6).
const BLUE_GRAY = { r: 0.20000000298023224, g: 0.4000000059604645, b: 0.6000000238418579, a: 1 }

function landingPage() {
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  graph.createNode('RECTANGLE', page.id, { name: 'Card', x: 49, y: 3, width: 345, height: 308 })
  new FigmaAPI(graph).currentPage.backgrounds = [
    { type: 'SOLID', color: { r: 0.2, g: 0.4, b: 0.6 }, opacity: 1, visible: true }
  ]
  return { graph, pageId: page.id }
}

function readArchive(bytes: Uint8Array) {
  const parsed = parseFigBuffer(bytes.slice().buffer)
  const raw = expectDefined(parsed.metaJSON, 'meta.json')
  const meta = readFigArchiveMeta(raw)
  if (!meta.success) throw new Error(`meta.json: ${v.summarize(meta.issues)}`)
  const png = expectDefined(parsed.thumbnailPNG, 'thumbnail.png')
  return {
    raw,
    meta: meta.output,
    thumbnailSize: expectDefined(imageSize(png), 'thumbnail size')
  }
}

describe('.fig meta.json', () => {
  test('records the document name, page background, and the thumbnail it rendered', async () => {
    const { graph, pageId } = landingPage()
    const { meta, thumbnailSize } = readArchive(
      await exportFigFile(graph, { pageId, renderHeadlessThumbnail: true, documentName: 'Landing' })
    )

    expect(meta.file_name).toBe('Landing')
    expect(meta.developer_related_links).toEqual([])
    expect(meta.client_meta.background_color).toEqual(BLUE_GRAY)
    expect(meta.client_meta.thumbnail_size).toEqual(thumbnailSize)
    expect(thumbnailSize.width).toBeGreaterThan(1)
    expect(meta.client_meta.render_coordinates).toEqual({ x: 49, y: 3, width: 345, height: 308 })
  })

  test('without a Cover page, the thumbnail shows the first page a person drew on', async () => {
    const { graph } = landingPage()
    // An internal page, such as the one library data lives on, listed before it.
    const internal = graph.addPage('Internal')
    graph.updateNode(internal.id, { internalOnly: true })
    graph.insertChildAt(internal.id, graph.rootId, 0)
    graph.createNode('RECTANGLE', internal.id, { x: 900, y: 900, width: 10, height: 10 })
    const { meta } = readArchive(await exportFigFile(graph, { renderHeadlessThumbnail: true }))

    expect(meta.client_meta.render_coordinates).toEqual({ x: 49, y: 3, width: 345, height: 308 })
  })

  test('a frame set as thumbnail is what the thumbnail shows, after a round trip too', async () => {
    const { graph, pageId } = landingPage()
    const cover = graph.createNode('FRAME', pageId, { x: 600, y: 40, width: 400, height: 200 })
    setDocumentThumbnail(graph, cover.id)
    const saved = await exportFigFile(graph, { pageId, renderHeadlessThumbnail: true })

    expect(readArchive(saved).meta.client_meta.render_coordinates).toEqual({
      x: 600,
      y: 40,
      width: 400,
      height: 200
    })
    const reopened = await parseFigFile(saved.slice().buffer, { populate: 'first-page' })
    expect(documentThumbnail(reopened)?.id).toBe(cover.id)
  })

  test('choosing a thumbnail in a reopened file draws a new one', async () => {
    const { graph, pageId } = landingPage()
    const cover = graph.createNode('FRAME', pageId, { x: 600, y: 40, width: 400, height: 200 })
    const saved = await exportFigFile(graph, { pageId, renderHeadlessThumbnail: true })
    const reopened = await parseFigFile(saved.slice().buffer, { populate: 'first-page' })
    // The only edit: the choice itself.
    setDocumentThumbnail(reopened, cover.id)
    const { meta } = readArchive(
      await exportFigFile(reopened, {
        pageId: reopened.getPages()[0].id,
        renderHeadlessThumbnail: true
      })
    )

    expect(meta.client_meta.render_coordinates).toEqual({ x: 600, y: 40, width: 400, height: 200 })
  })

  test('describes the placeholder when no thumbnail was rendered', async () => {
    const { graph } = landingPage()
    const { meta, thumbnailSize } = readArchive(await exportFigFile(graph))

    expect(meta.file_name).toBe('Untitled')
    expect(meta.client_meta.thumbnail_size).toEqual(thumbnailSize)
    expect(meta.client_meta.render_coordinates).toEqual({ x: 0, y: 0, width: 0, height: 0 })
  })

  test('keeps the edited layer when drawing the file preview throws', async () => {
    const { graph, pageId } = landingPage()

    const [card] = graph.getChildren(pageId)

    graph.updateNode(card.id, { name: 'Edited card' })

    const ck = await getCanvasKit()

    await withOffscreenRenderer(ck, async (renderer) => {
      renderer.renderSceneToCanvas = () => {
        throw new Error('Preview renderer unavailable')
      }

      const saved = await exportFigFile(graph, { ck, renderer, pageId })

      const reopened = await parseFigFile(saved.slice().buffer, { populate: 'first-page' })

      const [page] = reopened.getPages()

      expect(reopened.getChildren(page.id).map((node) => node.name)).toEqual(['Edited card'])

      const { meta, thumbnailSize } = readArchive(saved)

      expect(thumbnailSize).toEqual({ width: 1, height: 1 })

      expect(meta.client_meta.thumbnail_size).toEqual(thumbnailSize)
    })
  })

  test('a reopened file keeps its meta.json until an edit writes a new one', async () => {
    const { graph, pageId } = landingPage()
    const saved = await exportFigFile(graph, {
      pageId,
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    const reopened = await parseFigFile(saved.slice().buffer, { populate: 'first-page' })
    const reopenedPageId = reopened.getPages()[0].id

    expect(readArchive(await exportFigFile(reopened)).raw).toBe(readArchive(saved).raw)

    const [card] = reopened.getChildren(reopenedPageId)
    reopened.updateNode(card.id, { name: 'Edited card' })
    const { meta, thumbnailSize } = readArchive(
      await exportFigFile(reopened, {
        pageId: reopenedPageId,
        renderHeadlessThumbnail: true,
        documentName: 'Landing v2'
      })
    )

    expect(meta.file_name).toBe('Landing v2')
    expect(meta.client_meta.background_color).toEqual(BLUE_GRAY)
    expect(meta.client_meta.thumbnail_size).toEqual(thumbnailSize)
    expect(meta.client_meta.render_coordinates).toEqual({ x: 49, y: 3, width: 345, height: 308 })
  })

  test('an unchanged reopened file saved under another name changes only its meta.json name', async () => {
    const { graph, pageId } = landingPage()
    const saved = await exportFigFile(graph, {
      pageId,
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    const reopened = await parseFigFile(saved.slice().buffer, { populate: 'first-page' })

    expect(await exportFigFile(reopened, { documentName: 'Landing' })).toEqual(saved)

    const renamed = await exportFigFile(reopened, { documentName: 'Landing copy' })
    expect(readArchive(renamed).meta).toEqual({
      ...readArchive(saved).meta,
      file_name: 'Landing copy'
    })
    expect(omit(unzipSync(renamed), ['meta.json'])).toEqual(omit(unzipSync(saved), ['meta.json']))
  })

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
    const reopenedDetail = expectDefined(
      [...reopened.nodes.values()].find((node) => node.name === detail.name)
    )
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
      const original = readArchive(saved)
      const updated = readArchive(patched)
      expect(updated.meta.file_name).toBe('Landing v2')
      expect(updated.meta.client_meta).toEqual(original.meta.client_meta)
      expect(unzipSync(patched)['thumbnail.png']).toEqual(unzipSync(saved)['thumbnail.png'])

      // Deleting a top-level layer on a non-thumbnail page also keeps the archive thumbnail.
      reopened.deleteNode(reopenedDetail.id)
      const afterDelete = await exportFigFile(reopened, {
        ck,
        renderer,
        documentName: 'Landing v2'
      })
      expect(rendered).toBe(0)
      expect(unzipSync(afterDelete)['thumbnail.png']).toEqual(unzipSync(saved)['thumbnail.png'])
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
    expect(readArchive(saved).meta.client_meta.render_coordinates).toEqual({
      x: 10,
      y: 20,
      width: 200,
      height: 100
    })

    // Reparenting the thumbnail frame into another frame disqualifies it without touching rootId.
    const forReparent = await parseFigFile(saved.slice().buffer, { populate: 'all' })
    const reparentCover = expectDefined(
      [...forReparent.nodes.values()].find((node) => node.name === cover.name)
    )
    const reparentWrapper = expectDefined(
      [...forReparent.nodes.values()].find((node) => node.name === wrapper.name)
    )
    forReparent.reparentNode(reparentCover.id, reparentWrapper.id)
    const afterReparent = await exportFigFile(forReparent, {
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    expect(readArchive(afterReparent).meta.client_meta.render_coordinates).toEqual({
      x: 49,
      y: 3,
      width: 345,
      height: 308
    })

    // Deleting the thumbnail frame on a non-default page also invalidates the saved preview.
    const forDelete = await parseFigFile(saved.slice().buffer, { populate: 'all' })
    const deleteCover = expectDefined(
      [...forDelete.nodes.values()].find((node) => node.name === cover.name)
    )
    forDelete.deleteNode(deleteCover.id)
    const afterDelete = await exportFigFile(forDelete, {
      renderHeadlessThumbnail: true,
      documentName: 'Landing'
    })
    expect(readArchive(afterDelete).meta.client_meta.render_coordinates).toEqual({
      x: 49,
      y: 3,
      width: 345,
      height: 308
    })
  })

  test('neutral component edit hydrates a pending Cover page before re-rendering its thumbnail', async () => {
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
    const cover = graph.addPage('Cover')
    expectDefined(
      graph.createInstance(card.id, cover.id, { name: 'Cover card', x: 24, y: 16 }),
      'cover instance'
    )
    const saved = await exportFigFile(graph, {
      renderHeadlessThumbnail: true,
      documentName: 'Kit'
    })
    const original = readArchive(saved)
    expect(original.thumbnailSize.width).toBeGreaterThan(1)
    expect(original.meta.client_meta.render_coordinates).toEqual({
      x: 24,
      y: 16,
      width: 200,
      height: 120
    })

    // Reopen with only the Library page loaded so Cover is pending.
    const reopened = await parseFigFile(saved.slice().buffer, { populate: 'first-page' })
    const body = expectDefined([...reopened.nodes.values()].find((node) => node.name === 'Body'))
    reopened.updateNode(body.id, { opacity: 0.25 })

    const updated = await exportFigFile(reopened, {
      renderHeadlessThumbnail: true,
      documentName: 'Kit'
    })
    const updatedArchive = readArchive(updated)
    // Cover was hydrated and rendered (not replaced with a 1×1 placeholder) and differs visually.
    expect(updatedArchive.thumbnailSize.width).toBeGreaterThan(1)
    expect(updatedArchive.meta.client_meta.render_coordinates).toEqual(
      original.meta.client_meta.render_coordinates
    )
    expect(unzipSync(updated)['thumbnail.png']).not.toEqual(unzipSync(saved)['thumbnail.png'])
  })

  test('reparenting a layer out of a component used on the thumbnail page re-renders the thumbnail', async () => {
    const graph = new SceneGraph()
    const library = graph.getPages()[0]
    library.name = 'Library'
    const card = graph.createNode('COMPONENT', library.id, {
      name: 'Card',
      width: 200,
      height: 120
    })
    graph.createNode('RECTANGLE', card.id, {
      name: 'Badge',
      width: 80,
      height: 40,
      fills: [{ type: 'SOLID', color: { r: 0, g: 0.4, b: 1, a: 1 }, opacity: 1, visible: true }]
    })
    const cover = graph.addPage('Cover')
    expectDefined(graph.createInstance(card.id, cover.id, { name: 'Cover card' }), 'cover instance')
    const saved = await exportFigFile(graph, {
      renderHeadlessThumbnail: true,
      documentName: 'Kit'
    })

    const reopened = await parseFigFile(saved.slice().buffer, { populate: 'all' })
    const reopenedLibrary = expectDefined(
      reopened.getPages().find((page) => page.name === 'Library')
    )
    const badge = expectDefined([...reopened.nodes.values()].find((node) => node.name === 'Badge'))
    reopened.reparentNode(badge.id, reopenedLibrary.id)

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
