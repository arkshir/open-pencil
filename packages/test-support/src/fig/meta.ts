import { expectDefined } from '#test-support/assert'
import * as v from 'valibot'

import { parseFigBuffer, readFigArchiveMeta } from '@open-pencil/fig'
import { imageSize } from '@open-pencil/scene-graph/images'

/** Reads and validates `meta.json` and the `thumbnail.png` bytes and dimensions of a `.fig` archive. */
export function readArchiveMeta(bytes: Uint8Array) {
  const parsed = parseFigBuffer(bytes.slice().buffer)
  const raw = expectDefined(parsed.metaJSON, 'meta.json')
  const meta = readFigArchiveMeta(raw)
  if (!meta.success) throw new Error(`meta.json: ${v.summarize(meta.issues)}`)
  const thumbnailPNG = expectDefined(parsed.thumbnailPNG, 'thumbnail.png')
  return {
    raw,
    meta: meta.output,
    thumbnailPNG,
    thumbnailSize: expectDefined(imageSize(thumbnailPNG), 'thumbnail size')
  }
}
