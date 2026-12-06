import type { SceneGraph } from '@open-pencil/scene-graph'

import { createDefaultEditorState } from '#core/editor/state'
import type { EditorState } from '#core/editor/types'
import { resolveEditorProfile } from '#core/editor/views/profile'
import { deserializeSceneGraph, serializeSceneGraph } from '#core/kiwi/fig/parse/transfer'

import { cloneWorkerMotionPlayhead, shiftWorkerCanvasView } from './motion'
import type { WorkerCanvasView, WorkerGraphSnapshot, WorkerRenderState } from './protocol'

/** Input metrics paired with `EditorState` when snapshotting a frame request for the worker. */
export interface WorkerRenderStateInput {
  viewportWidth: number
  viewportHeight: number
  dpr: number
  showRulers: boolean
  interactive: boolean
  /** `mainTimeOrigin - workerTimeOrigin` in ms so live preview clocks align across threads. */
  timeOriginOffsetMs?: number
}

/**
 * Serializes `graph` into a portable worker snapshot, copying every image buffer so transferring
 * the returned `transfer` list never detaches the main thread's `graph.images` bytes.
 */
export function captureWorkerGraphSnapshot(graph: SceneGraph): {
  snapshot: WorkerGraphSnapshot
  transfer: Transferable[]
} {
  const serialized = serializeSceneGraph(graph)
  const transfer: Transferable[] = []
  const images: Array<[string, Uint8Array]> = serialized.images.map(([hash, bytes]) => {
    const copy = bytes.slice()
    transfer.push(copy.buffer)
    return [hash, copy]
  })
  return {
    snapshot: {
      rootId: serialized.rootId,
      nodes: serialized.nodes,
      images,
      variables: serialized.variables,
      variableCollections: serialized.variableCollections,
      instanceIndex: serialized.instanceIndex,
      figKiwiVersion: serialized.figKiwiVersion,
      documentColorSpace: serialized.documentColorSpace,
      documentKind: serialized.documentKind,
      enabledLibraries: serialized.enabledLibraries
    },
    transfer
  }
}

/** Rebuilds a worker-side `SceneGraph` mirror from a validated {@link WorkerGraphSnapshot}. */
export function restoreWorkerGraphSnapshot(snapshot: WorkerGraphSnapshot): SceneGraph {
  return deserializeSceneGraph({
    ...snapshot,
    figSchemaDeflated: null
  })
}

function captureProfileView(state: EditorState): {
  view: WorkerCanvasView
  readOnly: boolean
  layerEdits: WorkerRenderState['layerEdits']
  pathEdits: WorkerRenderState['pathEdits']
} {
  const profile = resolveEditorProfile(state)
  const view: WorkerCanvasView = profile.live
    ? {
        id: 'play',
        revision: profile.live.revision,
        motion: {
          startedAt: profile.live.motion.startedAt,
          pausedAt: profile.live.motion.pausedAt,
          started: profile.live.motion.started
        }
      }
    : { id: 'edit' }
  return {
    view,
    readOnly: !profile.edits,
    layerEdits: profile.layerEdits,
    pathEdits: profile.pathEdits
  }
}

/**
 * Extracts a plain, structured-cloneable snapshot of `state` for `layer: 'scene'` worker drawing.
 * Reads resolved behaviour through `resolveEditorProfile` and avoids reactive proxies, `Set`s,
 * and non-cloneable presentation callbacks.
 */
export function captureWorkerRenderState(
  state: EditorState,
  input: WorkerRenderStateInput
): WorkerRenderState {
  const profile = captureProfileView(state)
  return {
    currentPageId: state.currentPageId,
    documentKind: state.documentKind,
    view: profile.view,
    panX: state.panX,
    panY: state.panY,
    zoom: state.zoom,
    pageColor: {
      r: state.pageColor.r,
      g: state.pageColor.g,
      b: state.pageColor.b,
      a: state.pageColor.a
    },
    navigation: {
      phase: state.navigation.phase,
      generation: state.navigation.generation,
      lastInputAt: state.navigation.lastInputAt
    },
    renderVersion: state.renderVersion,
    sceneVersion: state.sceneVersion,
    canvasVersion: state.canvasVersion,
    focusedSlideId: state.focusedSlideId,
    editingTextId: state.editingTextId,
    showPixelGrid: state.showPixelGrid,
    rotationPreview: state.rotationPreview
      ? { nodeId: state.rotationPreview.nodeId, angle: state.rotationPreview.angle }
      : null,
    motionPlayhead: cloneWorkerMotionPlayhead(state.motionPlayhead),
    ...(input.timeOriginOffsetMs !== undefined && {
      timeOriginOffsetMs: input.timeOriginOffsetMs
    }),
    interactive: input.interactive,
    showRulers: input.showRulers,
    readOnly: profile.readOnly,
    layerEdits: profile.layerEdits,
    pathEdits: profile.pathEdits,
    viewportWidth: input.viewportWidth,
    viewportHeight: input.viewportHeight,
    dpr: input.dpr
  }
}

/** Hydrates a worker-side `EditorState` suitable for `SkiaRenderer.renderFromEditorState`. */
export function hydrateWorkerRenderState(
  snapshot: WorkerRenderState,
  fallbackTimeOriginOffsetMs = 0
): EditorState {
  const base = createDefaultEditorState(snapshot.currentPageId)
  const offsetMs = snapshot.timeOriginOffsetMs ?? fallbackTimeOriginOffsetMs
  return {
    ...base,
    documentKind: snapshot.documentKind,
    canvasView: shiftWorkerCanvasView(snapshot.view, offsetMs),
    panX: snapshot.panX,
    panY: snapshot.panY,
    zoom: snapshot.zoom,
    pageColor: snapshot.pageColor,
    navigation: snapshot.navigation,
    renderVersion: snapshot.renderVersion,
    sceneVersion: snapshot.sceneVersion,
    canvasVersion: snapshot.canvasVersion,
    focusedSlideId: snapshot.focusedSlideId,
    editingTextId: snapshot.editingTextId,
    showPixelGrid: snapshot.showPixelGrid,
    rotationPreview: snapshot.rotationPreview,
    motionPlayhead: snapshot.motionPlayhead,
    hostRestrictions: {
      readOnly: snapshot.readOnly,
      tools: null,
      layerEdits: snapshot.layerEdits,
      pathEdits: snapshot.pathEdits
    }
  }
}
