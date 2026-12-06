import { deflateSync } from 'fflate'

import { FigmaAPI } from '@open-pencil/core/figma-api'
import { parseFigFile } from '@open-pencil/core/io/formats/fig'
import { type parseFigBuffer, writeFigArchive } from '@open-pencil/fig'
import { getCompiledSchema, getSchemaBytes, type NodeChange } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'

/** Opens saved bytes as the editor does: only the first page is read up front. */
export const open = (bytes: Uint8Array) =>
  parseFigFile(bytes.slice().buffer, { populate: 'first-page' })

/** A parsed archive written back as a .fig, after a test edited its records. */
export function encodeArchive(
  parsed: ReturnType<typeof parseFigBuffer>,
  images?: { name: string; data: Uint8Array }[]
): Uint8Array {
  const kiwi = getCompiledSchema().encodeMessage({
    type: 'NODE_CHANGES',
    sessionID: 0,
    ackID: 0,
    nodeChanges: parsed.nodeChanges
  })
  return writeFigArchive({
    schemaDeflated: deflateSync(getSchemaBytes()),
    kiwiData: kiwi,
    thumbnailPNG: expectDefined(parsed.thumbnailPNG, 'thumbnail'),
    metaJSON: parsed.metaJSON ?? '{}',
    ...(images ? { images } : {})
  })
}

/** A single-page document with one card and a blue-gray page background for thumbnail/meta tests. */
export function landingPage() {
  const graph = new SceneGraph()
  const page = graph.getPages()[0]
  graph.createNode('RECTANGLE', page.id, { name: 'Card', x: 49, y: 3, width: 345, height: 308 })
  new FigmaAPI(graph).currentPage.backgrounds = [
    { type: 'SOLID', color: { r: 0.2, g: 0.4, b: 0.6 }, opacity: 1, visible: true }
  ]
  return { graph, pageId: page.id }
}

/** A .fig holding `nodeChanges` and nothing else, as a test writes one from records. */
export function archiveOfRecords(nodeChanges: NodeChange[]): ArrayBuffer {
  const kiwi = getCompiledSchema().encodeMessage({
    type: 'NODE_CHANGES',
    sessionID: 0,
    ackID: 0,
    nodeChanges
  })
  return new Uint8Array(
    writeFigArchive({
      schemaDeflated: deflateSync(getSchemaBytes()),
      kiwiData: kiwi,
      thumbnailPNG: new Uint8Array(),
      metaJSON: '{}'
    })
  ).buffer
}
