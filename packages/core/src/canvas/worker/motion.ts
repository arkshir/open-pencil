import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import { isRecord } from '@open-pencil/std/records'
import { SECOND_MS } from '@open-pencil/std/timing'

import type { EditorState, MotionPlayhead } from '#core/editor/types'
import { previewMoving, previewSeconds } from '#core/editor/views/preview'
import { resolveEditorProfile } from '#core/editor/views/profile'

import type { WorkerCanvasView, WorkerMotionPlayhead } from './protocol'

function toPlainValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Uint8Array) return value.slice()
  if (Array.isArray(value)) return value.map((item) => toPlainValue(item))
  if (!isRecord(value)) return value
  const copy: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) copy[key] = toPlainValue(entry)
  }
  return copy
}

/** Clones `playhead` into plain structured-cloneable objects free of reactive proxies. */
export function cloneWorkerMotionPlayhead(
  playhead: MotionPlayhead | null
): WorkerMotionPlayhead | null {
  if (!playhead) return null
  if (!playhead.held) {
    return { frameId: playhead.frameId, time: playhead.time, playing: playhead.playing }
  }
  const held: NonNullable<WorkerMotionPlayhead['held']> = {}
  for (const [nodeId, hold] of Object.entries(playhead.held)) {
    held[nodeId] = {
      base: toPlainValue(hold.base) as Partial<SceneNode>,
      fields: toPlainValue(hold.fields) as Partial<SceneNode>,
      transform: {
        x: hold.transform.x,
        y: hold.transform.y,
        rotation: hold.transform.rotation,
        scaleX: hold.transform.scaleX,
        scaleY: hold.transform.scaleY
      },
      grip: { x: hold.grip.x, y: hold.grip.y }
    }
  }
  return { frameId: playhead.frameId, time: playhead.time, playing: playhead.playing, held }
}

/**
 * Aligns live-preview `performance.now()` timestamps (`startedAt`, `pausedAt`) from the main
 * thread's clock into the worker's clock using `offsetMs = mainTimeOrigin - workerTimeOrigin`.
 */
export function shiftWorkerCanvasView(view: WorkerCanvasView, offsetMs: number): WorkerCanvasView {
  if (view.id !== 'play' || offsetMs === 0) return view
  const offsetSeconds = offsetMs / SECOND_MS
  return {
    id: 'play',
    revision: view.revision,
    motion: {
      startedAt: view.motion.startedAt + offsetSeconds,
      pausedAt: view.motion.pausedAt === null ? null : view.motion.pausedAt + offsetSeconds,
      started: view.motion.started
    }
  }
}

/** Whether `state` has an active, unpaused live preview timeline that still needs frames at `now`. */
export function hasActivePreviewMotion(
  graph: SceneGraph,
  state: EditorState,
  nowSeconds: number = previewSeconds()
): boolean {
  if (state.motionPlayhead !== null) return false
  const live = resolveEditorProfile(state).live
  return live?.motion.pausedAt === null
    ? previewMoving(graph, state.currentPageId, live.motion, nowSeconds)
    : false
}
