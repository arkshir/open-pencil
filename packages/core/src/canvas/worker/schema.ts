import * as v from 'valibot'

import type {
  EnabledLibraryBinding,
  SceneNode,
  Variable,
  VariableCollection
} from '@open-pencil/scene-graph'
import { isRecord } from '@open-pencil/std/records'

import { LAYER_EDIT_LEVELS, PATH_EDIT_LEVELS } from '#core/editor/views/types'
import { NAVIGATION_TRACE_EVENT_NAMES } from '#core/profiler'
import { WEB_FONT_PROVIDER_IDS } from '#core/text/web-font/resolver'

const finiteNumberSchema = v.pipe(v.number(), v.finite())
const positiveNumberSchema = v.pipe(v.number(), v.finite(), v.gtValue(0))
const nonNegativeNumberSchema = v.pipe(v.number(), v.finite(), v.minValue(0))
const nonNegativeIntSchema = v.pipe(v.number(), v.integer(), v.minValue(0))
const positiveIntSchema = v.pipe(v.number(), v.integer(), v.gtValue(0))

const sceneNodeSchema = v.custom<SceneNode>(
  (value) => isRecord(value) && typeof value.id === 'string'
)

const sceneNodeChangesSchema = v.custom<Partial<SceneNode>>((value) => isRecord(value))

const sceneNodeEntrySchema = v.tuple([v.string(), sceneNodeSchema])

const uint8ArraySchema = v.custom<Uint8Array>((value) => value instanceof Uint8Array)

const imageEntrySchema = v.tuple([v.string(), uint8ArraySchema])

const variableSchema = v.custom<Variable>(
  (value) => isRecord(value) && typeof value.id === 'string'
)

const variableEntrySchema = v.tuple([v.string(), variableSchema])

const variableCollectionSchema = v.custom<VariableCollection>(
  (value) => isRecord(value) && typeof value.id === 'string'
)

const variableCollectionEntrySchema = v.tuple([v.string(), variableCollectionSchema])

const enabledLibraryEntrySchema = v.tuple([
  v.string(),
  v.custom<EnabledLibraryBinding>((value) => isRecord(value))
])

const offscreenCanvasSchema = v.custom<OffscreenCanvas>(
  (value) => typeof OffscreenCanvas !== 'undefined' && value instanceof OffscreenCanvas
)

const fontLoadedSourceSchema = v.picklist([
  'local',
  'bundled',
  'fallback',
  'cache',
  'registered',
  'stand-in',
  ...WEB_FONT_PROVIDER_IDS
])

const workerFontFileSchema = v.object({
  fileId: nonNegativeIntSchema,
  data: v.custom<ArrayBuffer>((value) => value instanceof ArrayBuffer)
})

const workerFontShardSchema = v.object({
  fileId: nonNegativeIntSchema,
  replaced: v.boolean(),
  order: v.optional(finiteNumberSchema)
})

const workerFontFaceSchema = v.object({
  family: v.string(),
  style: v.string(),
  fileId: nonNegativeIntSchema,
  source: v.optional(fontLoadedSourceSchema),
  inferred: v.boolean(),
  familyReplaced: v.boolean(),
  shards: v.array(workerFontShardSchema)
})

const workerFontMissingFaceSchema = v.object({
  family: v.string(),
  style: v.string()
})

/** Replicated font binaries and face/shard/replaced/fallback metadata batch from the host. */
export const workerFontUpdateSchema = v.object({
  files: v.array(workerFontFileSchema),
  faces: v.array(workerFontFaceSchema),
  missingFaces: v.optional(v.array(workerFontMissingFaceSchema)),
  cjkFallbackFamilies: v.optional(v.array(v.string())),
  arabicFallbackFamilies: v.optional(v.array(v.string()))
})

const imageBitmapSchema = v.custom<ImageBitmap>(
  (value) => typeof ImageBitmap !== 'undefined' && value instanceof ImageBitmap
)

/** Live shader frame transferred as an `ImageBitmap` or RGBA_8888 pixel buffer fallback. */
export const workerLiveImageFrameSchema = v.variant('kind', [
  v.object({
    kind: v.literal('bitmap'),
    bitmap: imageBitmapSchema
  }),
  v.pipe(
    v.object({
      kind: v.literal('rgba'),
      width: positiveIntSchema,
      height: positiveIntSchema,
      pixels: uint8ArraySchema,
      alphaType: v.optional(v.picklist(['premul', 'unpremul']))
    }),
    v.check(
      (frame) => frame.pixels.byteLength === frame.width * frame.height * 4,
      'RGBA pixel buffer length must equal width * height * 4'
    )
  )
])

/** Plain `ViewportTransform` boundary schema. */
export const viewportTransformSchema = v.object({
  panX: finiteNumberSchema,
  panY: finiteNumberSchema,
  zoom: positiveNumberSchema
})

/** Plain RGBA `Color` boundary schema. */
export const colorSchema = v.object({
  r: finiteNumberSchema,
  g: finiteNumberSchema,
  b: finiteNumberSchema,
  a: finiteNumberSchema
})

/** Document or presentation `ColorProfile` boundary schema. */
export const colorProfileSchema = v.picklist(['srgb', 'display-p3'])

/** Active viewport `NavigationPhase` boundary schema. */
export const navigationPhaseSchema = v.picklist(['idle', 'pan', 'zoom', 'momentum', 'settling'])

/** Plain `NavigationState` boundary schema. */
export const navigationStateSchema = v.object({
  phase: navigationPhaseSchema,
  generation: nonNegativeIntSchema,
  lastInputAt: finiteNumberSchema
})

/** Document kind boundary schema. */
export const documentKindSchema = v.picklist(['design', 'slides', 'board'])

/** Plain `RotationPreview` boundary schema. */
export const rotationPreviewSchema = v.object({
  nodeId: v.string(),
  angle: finiteNumberSchema
})

const vectorPointSchema = v.object({
  x: finiteNumberSchema,
  y: finiteNumberSchema
})

const motionTransformSchema = v.object({
  x: finiteNumberSchema,
  y: finiteNumberSchema,
  rotation: finiteNumberSchema,
  scaleX: finiteNumberSchema,
  scaleY: finiteNumberSchema
})

const heldMotionSchema = v.object({
  base: sceneNodeChangesSchema,
  fields: sceneNodeChangesSchema,
  transform: motionTransformSchema,
  grip: vectorPointSchema
})

/** Plain `MotionPlayhead` boundary schema. */
export const motionPlayheadSchema = v.object({
  frameId: v.string(),
  time: nonNegativeNumberSchema,
  playing: v.boolean(),
  held: v.optional(v.record(v.string(), heldMotionSchema))
})

/** Plain `PreviewMotion` clock schema. */
export const previewMotionSchema = v.object({
  startedAt: finiteNumberSchema,
  pausedAt: v.nullable(finiteNumberSchema),
  started: v.boolean()
})

/** Structured-cloneable subset of `CanvasView` passed to the render worker. */
export const workerCanvasViewSchema = v.variant('id', [
  v.object({ id: v.literal('edit') }),
  v.object({
    id: v.literal('play'),
    revision: nonNegativeIntSchema,
    motion: previewMotionSchema
  })
])

/** Resolved runtime asset URLs forwarded from the main thread into the worker. */
export const workerRuntimeAssetsSchema = v.object({
  canvasKitURL: v.string(),
  bundledFontURLs: v.record(v.string(), v.string())
})

/** Tile-cache memory policy forwarded from the main thread. */
export const workerTileMemorySchema = v.object({
  deviceBytes: v.optional(positiveNumberSchema),
  hidden: v.boolean()
})

/** Localized canvas placeholder strings rendered inside the scene. */
export const workerPlaceholdersSchema = v.object({
  stickyPlaceholder: v.nullable(v.string()),
  connectorLabelPlaceholder: v.nullable(v.string())
})

/** Per-frame worker render phase durations (`render:scene` and `render:flush`) in milliseconds. */
export const workerFramePhasesSchema = v.object({
  sceneMs: nonNegativeNumberSchema,
  flushMs: nonNegativeNumberSchema
})

/** Per-frame worker tiled-scheduler counters carried in `frame-ack` telemetry. */
export const workerTileTelemetrySchema = v.object({
  jobsSubmitted: nonNegativeIntSchema,
  mandatoryCompleted: nonNegativeIntSchema,
  interruptibleCompleted: nonNegativeIntSchema,
  overBudgetJobs: nonNegativeIntSchema,
  deadlineOverruns: nonNegativeIntSchema,
  deadlineOverrunMs: nonNegativeNumberSchema,
  cancelledJobs: nonNegativeIntSchema,
  deferredJobs: nonNegativeIntSchema,
  remaining: nonNegativeIntSchema,
  maximumJobRenderMs: nonNegativeNumberSchema,
  tileCacheEntries: nonNegativeIntSchema,
  tileCacheBytes: nonNegativeNumberSchema,
  visibleTileCount: nonNegativeIntSchema,
  presentedTileCount: nonNegativeIntSchema,
  fallbackTileCount: nonNegativeIntSchema
})

const traceDetailValueSchema = v.union([finiteNumberSchema, v.string(), v.boolean(), v.null()])

/** Captured worker `NavigationTraceEvent` before main-thread `performance.timeOrigin` alignment. */
export const workerNavigationTraceEventSchema = v.object({
  name: v.picklist(NAVIGATION_TRACE_EVENT_NAMES),
  timestamp: finiteNumberSchema,
  detail: v.record(v.string(), traceDetailValueSchema)
})

/** Per-frame worker profiler, tile scheduler, and trace telemetry relayed in `frame-ack`. */
export const workerFrameTelemetrySchema = v.object({
  phases: workerFramePhasesSchema,
  tiles: workerTileTelemetrySchema,
  totalNodes: nonNegativeIntSchema,
  culledNodes: nonNegativeIntSchema,
  drawCalls: nonNegativeIntSchema,
  gpuTimeMs: nonNegativeNumberSchema,
  scenePictureCacheHit: v.boolean(),
  scenePictureMode: v.picklist(['hit', 'record', 'volatile', 'none']),
  scenePictureMissReason: v.string(),
  traces: v.array(workerNavigationTraceEventSchema)
})

const documentSettingsSchema = v.object({
  colorSpace: colorProfileSchema,
  kind: documentKindSchema,
  libraries: v.array(enabledLibraryEntrySchema)
})

/** Committed node upsert carried inside a {@link workerGraphDeltaSchema} batch. */
export const workerNodeUpsertSchema = v.object({
  node: sceneNodeSchema,
  changedKeys: v.optional(v.array(v.string())),
  directMutation: v.optional(v.boolean())
})

/** Transient live-preview update (`node:previewUpdated`) preserving preview cache invalidation. */
export const workerNodePreviewUpdateSchema = v.object({
  id: v.string(),
  changes: sceneNodeChangesSchema,
  absent: v.optional(v.array(v.string())),
  editedFields: v.optional(v.array(v.string()))
})

/** Structural change notification requiring boolean, pattern, and chunk-topology invalidation. */
export const workerStructureInvalidationSchema = v.object({
  nodeId: v.string(),
  parentId: v.nullable(v.string())
})

/** Incremental `SceneGraph` delta batch posted between full snapshots. */
export const workerGraphDeltaSchema = v.object({
  nodes: v.array(workerNodeUpsertSchema),
  previews: v.array(workerNodePreviewUpdateSchema),
  removed: v.array(v.string()),
  structural: v.array(workerStructureInvalidationSchema),
  redrawNodes: v.array(v.string()),
  variables: v.array(v.tuple([v.string(), v.nullable(variableSchema)])),
  collections: v.array(v.tuple([v.string(), v.nullable(variableCollectionSchema)])),
  images: v.array(imageEntrySchema),
  removedImages: v.array(v.string()),
  forgottenImages: v.array(v.string()),
  settings: v.optional(documentSettingsSchema),
  positionPreviewVersion: v.optional(nonNegativeIntSchema)
})

/** Portable `SceneGraph` snapshot transferred on attach and `graph:replaced`. */
export const workerGraphSnapshotSchema = v.object({
  rootId: v.string(),
  nodes: v.array(sceneNodeEntrySchema),
  images: v.array(imageEntrySchema),
  variables: v.array(variableEntrySchema),
  variableCollections: v.array(variableCollectionEntrySchema),
  instanceIndex: v.array(v.tuple([v.string(), v.array(v.string())])),
  figKiwiVersion: v.nullable(finiteNumberSchema),
  documentColorSpace: colorProfileSchema,
  documentKind: documentKindSchema,
  enabledLibraries: v.optional(v.array(enabledLibraryEntrySchema))
})

/** Plain structured-cloneable subset of `EditorState` required to draw the `scene` layer. */
export const workerRenderStateSchema = v.object({
  currentPageId: v.string(),
  documentKind: documentKindSchema,
  view: workerCanvasViewSchema,
  panX: finiteNumberSchema,
  panY: finiteNumberSchema,
  zoom: positiveNumberSchema,
  pageColor: colorSchema,
  navigation: navigationStateSchema,
  renderVersion: nonNegativeIntSchema,
  sceneVersion: nonNegativeIntSchema,
  canvasVersion: nonNegativeIntSchema,
  focusedSlideId: v.nullable(v.string()),
  editingTextId: v.nullable(v.string()),
  showPixelGrid: v.optional(v.boolean()),
  rotationPreview: v.nullable(rotationPreviewSchema),
  motionPlayhead: v.nullable(motionPlayheadSchema),
  timeOriginOffsetMs: v.optional(finiteNumberSchema),
  interactive: v.boolean(),
  showRulers: v.boolean(),
  readOnly: v.boolean(),
  layerEdits: v.picklist(LAYER_EDIT_LEVELS),
  pathEdits: v.picklist(PATH_EDIT_LEVELS),
  viewportWidth: nonNegativeNumberSchema,
  viewportHeight: nonNegativeNumberSchema,
  dpr: positiveNumberSchema
})

const surfaceMountFields = {
  requestId: nonNegativeIntSchema,
  surfaceId: v.string(),
  width: positiveNumberSchema,
  height: positiveNumberSchema,
  dpr: positiveNumberSchema,
  documentColorSpace: colorProfileSchema,
  wideGamutDisplay: v.boolean(),
  placeholders: v.optional(workerPlaceholdersSchema),
  memory: v.optional(workerTileMemorySchema)
}

/** Discriminated-union commands posted from the host thread to the canvas render worker. */
export const workerCommandSchema = v.variant('type', [
  v.object({
    type: v.literal('bootstrap'),
    requestId: nonNegativeIntSchema,
    assets: workerRuntimeAssetsSchema,
    mainTimeOrigin: finiteNumberSchema
  }),
  v.object({
    type: v.literal('set-document'),
    documentId: v.string(),
    documentRevision: nonNegativeIntSchema,
    snapshot: workerGraphSnapshotSchema,
    blockedNodeIds: v.optional(v.array(v.string()))
  }),
  v.object({
    type: v.literal('sync-fonts'),
    update: workerFontUpdateSchema
  }),
  v.object({
    type: v.literal('update-blocked-nodes'),
    documentId: v.string(),
    documentRevision: nonNegativeIntSchema,
    block: v.array(v.string()),
    unblock: v.array(v.string())
  }),
  v.object({
    type: v.literal('apply-delta'),
    documentId: v.string(),
    documentRevision: nonNegativeIntSchema,
    delta: workerGraphDeltaSchema
  }),
  v.object({
    type: v.literal('dispose-document'),
    documentId: v.string()
  }),
  v.object({
    type: v.literal('attach-surface'),
    ...surfaceMountFields,
    documentId: v.string(),
    canvas: v.optional(v.nullable(offscreenCanvasSchema))
  }),
  v.object({
    type: v.literal('resize-surface'),
    surfaceId: v.string(),
    width: positiveNumberSchema,
    height: positiveNumberSchema,
    dpr: positiveNumberSchema,
    documentColorSpace: v.optional(colorProfileSchema),
    wideGamutDisplay: v.optional(v.boolean())
  }),
  v.object({
    type: v.literal('release-surface'),
    surfaceId: v.string()
  }),
  v.object({
    type: v.literal('restore-surface'),
    ...surfaceMountFields
  }),
  v.object({
    type: v.literal('detach-surface'),
    surfaceId: v.string()
  }),
  v.object({
    type: v.literal('render'),
    surfaceId: v.string(),
    documentRevision: nonNegativeIntSchema,
    frameSequence: nonNegativeIntSchema,
    state: workerRenderStateSchema,
    suspended: v.optional(v.boolean())
  }),
  v.object({
    type: v.literal('set-suspended'),
    surfaceId: v.string(),
    suspended: v.boolean()
  }),
  v.object({
    type: v.literal('set-tile-memory'),
    surfaceId: v.string(),
    memory: workerTileMemorySchema
  }),
  v.object({
    type: v.literal('set-placeholders'),
    surfaceId: v.string(),
    placeholders: workerPlaceholdersSchema
  }),
  v.object({
    type: v.literal('set-profiler-visible'),
    surfaceId: v.string(),
    visible: v.boolean()
  }),
  v.object({
    type: v.literal('set-transient-preview'),
    surfaceId: v.string(),
    id: v.string(),
    pageId: v.string(),
    bytes: uint8ArraySchema,
    replaceId: v.optional(v.string()),
    insertIndex: v.optional(nonNegativeIntSchema)
  }),
  v.object({
    type: v.literal('delete-transient-preview'),
    surfaceId: v.string(),
    id: v.string()
  }),
  v.object({
    type: v.literal('clear-transient-previews'),
    surfaceId: v.string()
  }),
  v.object({
    type: v.literal('set-live-image'),
    surfaceId: v.string(),
    hash: v.string(),
    nodeIds: v.array(v.string()),
    frame: v.nullable(workerLiveImageFrameSchema)
  }),
  v.object({
    type: v.literal('dispose')
  })
])

/** Discriminated-union events posted from the canvas render worker to the host thread. */
export const workerEventSchema = v.variant('type', [
  v.object({
    type: v.literal('worker-ready')
  }),
  v.object({
    type: v.literal('bootstrap-ready'),
    requestId: nonNegativeIntSchema,
    workerTimeOrigin: finiteNumberSchema
  }),
  v.object({
    type: v.literal('bootstrap-error'),
    requestId: nonNegativeIntSchema,
    error: v.string()
  }),
  v.object({
    type: v.literal('surface-ready'),
    requestId: nonNegativeIntSchema,
    surfaceId: v.string(),
    presentation: colorProfileSchema
  }),
  v.object({
    type: v.literal('surface-error'),
    requestId: nonNegativeIntSchema,
    surfaceId: v.string(),
    error: v.string()
  }),
  v.object({
    type: v.literal('surface-presentation'),
    surfaceId: v.string(),
    presentation: v.nullable(colorProfileSchema)
  }),
  v.object({
    type: v.literal('surface-restored'),
    surfaceId: v.string(),
    presentation: colorProfileSchema
  }),
  v.object({
    type: v.literal('request-emoji-font')
  }),
  v.object({
    type: v.literal('frame-ack'),
    surfaceId: v.string(),
    pageId: v.string(),
    documentRevision: nonNegativeIntSchema,
    frameSequence: nonNegativeIntSchema,
    renderVersion: nonNegativeIntSchema,
    sceneVersion: nonNegativeIntSchema,
    navigationGeneration: nonNegativeIntSchema,
    drawnView: viewportTransformSchema,
    tiledSceneCovered: v.boolean(),
    tiledScenePending: v.boolean(),
    tiledSceneBackgroundPending: v.boolean(),
    visibleTileProgress: nonNegativeIntSchema,
    hasPendingWork: v.boolean(),
    telemetry: v.optional(workerFrameTelemetrySchema)
  }),
  v.object({
    type: v.literal('live-image-fallback'),
    surfaceId: v.string(),
    hash: v.string()
  }),
  v.object({
    type: v.literal('worker-error'),
    surfaceId: v.optional(v.string()),
    error: v.string()
  })
])
