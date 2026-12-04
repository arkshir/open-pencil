import type { GUID } from '@open-pencil/kiwi/fig'
import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import {
  buildFigKiwi,
  type FigDataCompressor,
  type FigFileKind
} from '@open-pencil/kiwi/fig/container'
import { guidToString } from '@open-pencil/kiwi/fig/guid'
import {
  ByteBuffer,
  type RuntimeCodec,
  type RuntimeMessage
} from '@open-pencil/kiwi/schema-runtime'

import {
  hasReusableArchiveThumbnail,
  readFigArchiveCanvasParts,
  readFigArchiveMedia,
  renameFigArchiveMetaJSON,
  streamFigArchive,
  type FigImageEntry
} from '../archive'
import { createResourceResolver, duplicateResourceIds } from '../document/resource-reference'
import {
  collectionModeIds,
  isModeledVariableType,
  variableCollectionId
} from '../document/variables'
import { mapBlobIndices } from '../node-change/blobs'
import { guidKey } from './entry'
import { mergeRecords, type FigRecordPatch } from './merge'
import { archiveCodec, scanMessage } from './scan'

export {
  entryPathKey,
  type FigEntryListPatch,
  type FigEntryPatch,
  type FigRecordFieldPatch
} from './fields'
export { patchFigRecords, type FigRecordPatch } from './merge'
export {
  figArchiveComponentUsePages,
  figArchiveRecordPages,
  figComponentUsePages,
  figRecordPages
} from './pages'

/** Archive facts a patch is built against: where new blob indices and new GUIDs start. */
/** A variable record the reader left out, with the collection it names as the reader finds it. */
export interface FigUnreadVariable {
  record: NodeChange
  /** Absent when the record names no collection the file holds. */
  collectionId?: string
}

export interface FigArchiveRecordInfo {
  /** Record identities on every page, including pages not materialized in the graph. */
  recordIds: string[]
  blobCount: number
  /** Above every local ID the archive uses with session 0 or 1, the sessions new GUIDs take. */
  nextLocalId: number
  imageHashes: string[]
  /** The document record's GUID, as `session:local`. */
  documentId: string | null
  /**
   * Variable records the reader leaves out of the document, such as one of a type OpenPencil does
   * not model; a save writes them back as they are.
   */
  unreadVariables: FigUnreadVariable[]
  /**
   * Styles, variables, and collections past the first of a library key and version, which the
   * document makes its own on opening (`duplicateResourceIds`). Remove in 0.19.
   */
  duplicateResources: string[]
  /**
   * The slot content frames the file keeps and the records below them, for a save that writes
   * an instance's slot assignment without the layers to show its content.
   */
  slotContent: FigSlotContent
  /** Whether the archive already holds a usable preview and valid `meta.json` a save can keep. */
  hasThumbnail?: boolean
}

/** Records kept apart from the archive, with the blobs they cite, which their indices number. */
export interface FigSlotContent {
  records: NodeChange[]
  blobs: Uint8Array[]
}

interface FigPatchedArchiveBaseInput {
  /** Images the archive does not hold yet. */
  images: FigImageEntry[]
  /** The zstd level the document data is written at; the archive is read whatever it used. */
  compressionLevel?: number
  /** A design file or a FigJam board; the archive's own kind when omitted. */
  kind?: FigFileKind
}

export type FigPatchedArchiveInput = FigPatchedArchiveBaseInput &
  (
    | {
        /**
         * Keep the archive's existing `thumbnail.png` and `meta.json` `client_meta`, updating only
         * `file_name` when `documentName` differs. Used when the thumbnail subject was not edited.
         */
        keepArchiveThumbnail: true
        /** The file name written into `meta.json` when `keepArchiveThumbnail` is set. */
        documentName?: string
        thumbnailPNG?: never
        metaJSON?: never
      }
    | {
        keepArchiveThumbnail?: false
        thumbnailPNG: Uint8Array
        metaJSON: string
        documentName?: never
      }
  )

/** A patched `.fig` document's encoded Kiwi message before Zstd compression. */
export interface PreparedPatchedFigCanvas {
  schemaDeflated: Uint8Array
  kiwiData: Uint8Array
  figKiwiVersion: number
  kind: FigFileKind
}

function isGuidLike(value: object): value is GUID {
  return (
    'sessionID' in value &&
    'localID' in value &&
    typeof value.sessionID === 'number' &&
    typeof value.localID === 'number'
  )
}

/** Every GUID an archive embeds, record identities and references alike. */
function highestLocalId(records: readonly NodeChange[]): number {
  let highest = 0
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (isGuidLike(value) && (value.sessionID === 0 || value.sessionID === 1))
      highest = Math.max(highest, value.localID)
    for (const item of Object.values(value)) visit(item)
  }
  visit(records)
  return highest
}

export function figArchiveRecordInfo(archive: {
  records: readonly NodeChange[]
  /** The variable and collection records, whole; `records` may hold only their headers. */
  resources: readonly NodeChange[]
  slotContent: readonly NodeChange[]
  blobs: readonly Uint8Array[]
  imageHashes: readonly string[]
  thumbnailPNG?: Uint8Array | null
  metaJSON?: string | null
}): FigArchiveRecordInfo {
  return {
    recordIds: archive.records.flatMap((record) =>
      record.guid ? [guidToString(record.guid)] : []
    ),
    blobCount: archive.blobs.length,
    nextLocalId: highestLocalId(archive.records) + 1,
    imageHashes: [...archive.imageHashes],
    documentId: guidKey(archive.records.find((record) => record.type === 'DOCUMENT')?.guid) ?? null,
    slotContent: withCitedBlobs(archive.slotContent, archive.blobs),
    unreadVariables: unreadVariables(archive.resources),
    duplicateResources: duplicateResourceIds(archive.records),
    hasThumbnail: hasReusableArchiveThumbnail(archive.thumbnailPNG, archive.metaJSON)
  }
}

/** Records with the archive blobs they cite, renumbered from 0 in the order they are cited. */
function withCitedBlobs(
  records: readonly NodeChange[],
  archiveBlobs: readonly Uint8Array[]
): FigSlotContent {
  const cited = new Map<number, number>()
  const blobs: Uint8Array[] = []
  const renumbered = records.map((record) =>
    mapBlobIndices(record, (index) => {
      const known = cited.get(index)
      if (known !== undefined) return known
      cited.set(index, blobs.length)
      blobs.push(archiveBlobs[index] ?? new Uint8Array())
      return blobs.length - 1
    })
  )
  return { records: renumbered, blobs }
}

function unreadVariables(resources: readonly NodeChange[]): FigUnreadVariable[] {
  const resolve = createResourceResolver(resources)
  const modesOf = collectionModeIds(resources)
  return resources
    .filter(
      (record) => record.type === 'VARIABLE' && !isModeledVariableType(record.variableResolvedType)
    )
    .map((record) => {
      const collectionId = variableCollectionId(record, resolve, modesOf)
      return collectionId ? { record, collectionId } : { record }
    })
}

function varUint(value: number): Uint8Array {
  const bb = new ByteBuffer()
  bb.writeVarUint(value)
  return bb.toUint8Array().slice()
}

function encoded(codec: RuntimeCodec, type: string, value: unknown): Uint8Array {
  const bb = new ByteBuffer()
  codec.schema.encode(codec.schema.definition(type), value as RuntimeMessage, bb)
  return bb.toUint8Array().slice()
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  let length = 0
  for (const chunk of chunks) length += chunk.byteLength
  const result = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

/**
 * The archive's message with the patch applied. Untouched records and blobs are copied as the
 * bytes they are and only written records are encoded, so the cost follows the edit.
 */
export function patchFigMessage(
  schemaDeflated: Uint8Array,
  dataRaw: Uint8Array,
  patch: FigRecordPatch
): Uint8Array {
  const codec = archiveCodec(schemaDeflated)
  const { schema } = codec
  const scanned = scanMessage(codec, dataRaw)
  const recordsPart = scanned.parts.find((part) => part.kind === 'records')
  // Only the records an edit changed some fields of are decoded; the rest stay bytes.
  const decode = (bytes: Uint8Array): NodeChange => {
    if (recordsPart?.kind !== 'records') throw new Error('The archive has no records')
    return schema.decode(schema.definition(recordsPart.type), new ByteBuffer(bytes))
  }
  const merged = mergeRecords(scanned.records, patch, decode)
  const blobs = (type: string) => [
    ...scanned.blobs,
    ...patch.blobs.map((bytes) => encoded(codec, type, { bytes }))
  ]
  // Appended one by one: a document's records are far more than a call can take as arguments.
  const chunks: Uint8Array[] = []
  const appendField = (fieldId: number, values: readonly Uint8Array[]) => {
    chunks.push(varUint(fieldId), varUint(values.length))
    for (const value of values) chunks.push(value)
  }
  for (const part of scanned.parts) {
    if (part.kind === 'bytes') chunks.push(part.bytes)
    else if (part.kind === 'blobs') appendField(part.fieldId, blobs(part.type))
    else
      appendField(
        part.fieldId,
        merged.map((entry) =>
          entry.value instanceof Uint8Array ? entry.value : encoded(codec, part.type, entry.value)
        )
      )
  }
  if (!scanned.hasBlobs && patch.blobs.length > 0) {
    const field = schema.definition('Message').fields.find((entry) => entry.name === 'blobs')
    if (!field?.definition) throw new Error('The archive schema has no blobs')
    appendField(field.id, blobs(field.definition.name))
  }
  chunks.push(varUint(0))
  return concat(chunks)
}

/**
 * Patches the archive's Kiwi message without compressing it yet, so callers with a native
 * compressor (such as desktop's Rust `compress_fig_canvas`) can compress `kiwiData` off-thread
 * before streaming the archive around it via `streamPatchedFigArchive`.
 */
export function preparePatchedFigCanvas(
  bytes: ArrayBuffer,
  patch: FigRecordPatch
): PreparedPatchedFigCanvas {
  const parts = readFigArchiveCanvasParts(bytes)
  return {
    schemaDeflated: parts.schemaDeflated.slice(),
    kiwiData: patchFigMessage(parts.schemaDeflated, parts.dataRaw, patch),
    figKiwiVersion: parts.figKiwiVersion,
    kind: parts.kind
  }
}

/**
 * Streams a patched `.fig` archive around an already-compressed `canvasFig`, passing the
 * archive's unchanged images, videos, and (when `keepArchiveThumbnail` is set) thumbnail through
 * as views of `bytes` without re-decompressing `canvas.fig`.
 */
export function streamPatchedFigArchive(
  bytes: ArrayBuffer,
  canvasFig: Uint8Array,
  input: FigPatchedArchiveInput
): ReadableStream<Uint8Array> {
  const media = readFigArchiveMedia(bytes)
  const archiveImages = new Set(media.images.map(([hash]) => hash))
  let thumbnailPNG: Uint8Array
  let metaJSON: string
  if (input.keepArchiveThumbnail) {
    if (!media.thumbnailPNG || !media.metaJSON) {
      throw new Error('Archive has no thumbnail or meta.json to keep')
    }
    const renamed = input.documentName
      ? renameFigArchiveMetaJSON(media.metaJSON, input.documentName)
      : media.metaJSON
    if (renamed === null) {
      throw new Error('Archive has invalid meta.json to keep')
    }
    thumbnailPNG = media.thumbnailPNG
    metaJSON = renamed
  } else {
    thumbnailPNG = input.thumbnailPNG
    metaJSON = input.metaJSON
  }
  return streamFigArchive({
    canvasFig,
    thumbnailPNG,
    metaJSON,
    images: [
      ...media.images.map(([name, data]) => ({ name: `images/${name}`, data })),
      ...media.videos.map(([name, data]) => ({ name: `videos/${name}`, data })),
      ...input.images.filter((image) => !archiveImages.has(image.name.replace(/^images\//, '')))
    ]
  })
}

/**
 * The archive with the patch applied, in the archive's own schema, written as its reader asks for
 * it. The document is patched and compressed before this returns; the archive's images then pass
 * through as views of `bytes`, so a save holds them once.
 */
export function patchFigArchive(
  bytes: ArrayBuffer,
  patch: FigRecordPatch,
  input: FigPatchedArchiveInput,
  compress?: FigDataCompressor
): ReadableStream<Uint8Array> {
  const prepared = preparePatchedFigCanvas(bytes, patch)
  const canvasFig = buildFigKiwi(
    prepared.schemaDeflated,
    prepared.kiwiData,
    prepared.figKiwiVersion,
    compress,
    input.kind ?? prepared.kind
  )
  return streamPatchedFigArchive(bytes, canvasFig, input)
}
