import { describe, expect, setDefaultTimeout, test } from 'bun:test'

import { landingPage } from '#core-tests/helpers/fig/archive'
import { omit } from 'es-toolkit'
import { unzipSync } from 'fflate'

import { withOffscreenRenderer } from '@open-pencil/core/canvas'
import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { exportFigFile, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { documentThumbnail, setDocumentThumbnail } from '@open-pencil/scene-graph/thumbnail'
import { readArchiveMeta } from '@open-pencil/test-support/fig/meta'

setDefaultTimeout(60_000)

// The float32 values the canvas record stores for rgb(0.2, 0.4, 0.6).
const BLUE_GRAY = { r: 0.20000000298023224, g: 0.4000000059604645, b: 0.6000000238418579, a: 1 }

describe('.fig meta.json', () => {
  test('records the document name, page background, and the thumbnail it rendered', async () => {
    const { graph, pageId } = landingPage()
    const { meta, thumbnailSize } = readArchiveMeta(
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
    const { meta } = readArchiveMeta(await exportFigFile(graph, { renderHeadlessThumbnail: true }))

    expect(meta.client_meta.render_coordinates).toEqual({ x: 49, y: 3, width: 345, height: 308 })
  })

  test('a frame set as thumbnail is what the thumbnail shows, after a round trip too', async () => {
    const { graph, pageId } = landingPage()
    const cover = graph.createNode('FRAME', pageId, { x: 600, y: 40, width: 400, height: 200 })
    setDocumentThumbnail(graph, cover.id)
    const saved = await exportFigFile(graph, { pageId, renderHeadlessThumbnail: true })

    expect(readArchiveMeta(saved).meta.client_meta.render_coordinates).toEqual({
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
    const { meta } = readArchiveMeta(
      await exportFigFile(reopened, {
        pageId: reopened.getPages()[0].id,
        renderHeadlessThumbnail: true
      })
    )

    expect(meta.client_meta.render_coordinates).toEqual({ x: 600, y: 40, width: 400, height: 200 })
  })

  test('describes the placeholder when no thumbnail was rendered', async () => {
    const { graph } = landingPage()
    const { meta, thumbnailSize } = readArchiveMeta(await exportFigFile(graph))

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

      const { meta, thumbnailSize } = readArchiveMeta(saved)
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

    expect(readArchiveMeta(await exportFigFile(reopened)).raw).toBe(readArchiveMeta(saved).raw)

    const [card] = reopened.getChildren(reopenedPageId)
    reopened.updateNode(card.id, { name: 'Edited card' })
    const { meta, thumbnailSize } = readArchiveMeta(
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
    expect(readArchiveMeta(renamed).meta).toEqual({
      ...readArchiveMeta(saved).meta,
      file_name: 'Landing copy'
    })
    expect(omit(unzipSync(renamed), ['meta.json'])).toEqual(omit(unzipSync(saved), ['meta.json']))
  })
})
