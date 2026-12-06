import type { SceneGraph } from '@open-pencil/scene-graph'

import type { SkiaRenderer } from '#core/canvas/renderer/skia'
import { isLocalCanvasRenderer, type CanvasRenderer } from '#core/editor/renderers'
import { previewSeconds } from '#core/editor/views/preview'
import {
  captureNavigationTrace,
  replayNavigationTrace,
  type NavigationTraceEvent,
  type RemoteSceneMetrics
} from '#core/profiler'
import { withTextInkMeasurer } from '#core/text/ink'

import { buildFrameAck } from './defaults'
import { hasActivePreviewMotion } from './motion'
import type {
  WorkerFrameAck,
  WorkerFrameTelemetry,
  WorkerRenderState,
  WorkerTileTelemetry
} from './protocol'
import { hydrateWorkerRenderState } from './snapshot'

function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function nonNegativeInt(value: unknown): number {
  return Math.max(0, Math.round(nonNegativeFinite(value)))
}

function extractTileTelemetry(traces: readonly NavigationTraceEvent[]): WorkerTileTelemetry {
  let schedulerDetail: NavigationTraceEvent['detail'] | null = null
  for (let i = traces.length - 1; i >= 0; i--) {
    const entry = traces[i]
    if (entry.name === 'render:end' && entry.detail.layer === 'tiled-scheduler') {
      schedulerDetail = entry.detail
      break
    }
  }
  const mandatoryCompleted = nonNegativeInt(schedulerDetail?.mandatoryCompleted)
  const interruptibleCompleted = nonNegativeInt(schedulerDetail?.interruptibleCompleted)
  const deferredJobs = nonNegativeInt(schedulerDetail?.deferredJobs)
  const deadlineOverrunMs = nonNegativeFinite(schedulerDetail?.deadlineOverrunMs)
  return {
    // Each executed TileScheduler job ends as mandatoryCompleted, interruptibleCompleted, or deferredJobs.
    jobsSubmitted: mandatoryCompleted + interruptibleCompleted + deferredJobs,
    mandatoryCompleted,
    interruptibleCompleted,
    overBudgetJobs: nonNegativeInt(schedulerDetail?.overBudgetJobs),
    deadlineOverruns: deadlineOverrunMs > 0 ? 1 : 0,
    deadlineOverrunMs,
    cancelledJobs: nonNegativeInt(schedulerDetail?.cancelledJobs),
    deferredJobs,
    remaining: nonNegativeInt(schedulerDetail?.remaining),
    maximumJobRenderMs: nonNegativeFinite(schedulerDetail?.maximumJobRenderMs),
    tileCacheEntries: nonNegativeInt(schedulerDetail?.tileCacheEntries),
    tileCacheBytes: nonNegativeFinite(schedulerDetail?.tileCacheBytes),
    visibleTileCount: nonNegativeInt(schedulerDetail?.visibleTileCount),
    presentedTileCount: nonNegativeInt(schedulerDetail?.presentedTileCount),
    fallbackTileCount: nonNegativeInt(schedulerDetail?.fallbackTileCount)
  }
}

/**
 * Converts a worker `performance.now()` timestamp into the main thread's clock using
 * `timeOriginOffsetMs = mainTimeOrigin - workerTimeOrigin`.
 */
export function alignWorkerTimestamp(workerTimestamp: number, timeOriginOffsetMs = 0): number {
  return workerTimestamp - timeOriginOffsetMs
}

/** Runs `draw` inside a scoped trace capture and packages per-frame worker telemetry. */
export function captureWorkerFrameTelemetry(
  renderer: SkiaRenderer,
  draw: () => void
): WorkerFrameTelemetry {
  const { events } = captureNavigationTrace(draw)
  const { stats } = renderer.profiler
  return {
    phases: {
      sceneMs: nonNegativeFinite(stats.sceneTime),
      flushMs: nonNegativeFinite(stats.flushTime)
    },
    tiles: extractTileTelemetry(events),
    totalNodes: nonNegativeInt(stats.totalNodes),
    culledNodes: nonNegativeInt(stats.culledNodes),
    drawCalls: nonNegativeInt(stats.drawCalls),
    gpuTimeMs: nonNegativeFinite(stats.gpuTime),
    scenePictureCacheHit: stats.scenePictureCacheHit,
    scenePictureMode: stats.scenePictureMode,
    scenePictureMissReason: stats.scenePictureMissReason,
    traces: events
  }
}

/** Renders one scene frame inside the worker and returns its telemetry-enriched `frame-ack`. */
export function renderWorkerSurfaceFrame(params: {
  surfaceId: string
  documentRevision: number
  frameSequence: number
  state: WorkerRenderState
  renderer: SkiaRenderer
  graph: SceneGraph
  timeOriginOffsetMs: number
}): { ack: WorkerFrameAck; activeMotion: boolean } {
  const { surfaceId, documentRevision, frameSequence, state, renderer, graph, timeOriginOffsetMs } =
    params
  const frameNow = previewSeconds()
  const editorState = hydrateWorkerRenderState(state, timeOriginOffsetMs)
  const telemetry = captureWorkerFrameTelemetry(renderer, () => {
    // Worker realms run outside Editor's main-thread measurer registry, so install the worker
    // renderer's own text ink measurer around scene drawing for exact chunk and saveLayer bounds.
    withTextInkMeasurer(
      (node) => renderer.measureTextInk(node),
      () => {
        renderer.renderFromEditorState(
          editorState,
          graph,
          null,
          state.viewportWidth,
          state.viewportHeight,
          state.showRulers,
          'scene',
          state.interactive,
          state.dpr
        )
      }
    )
  })
  return {
    ack: buildFrameAck(surfaceId, documentRevision, frameSequence, state, renderer, telemetry),
    activeMotion: hasActivePreviewMotion(graph, editorState, frameNow)
  }
}

/** Replays captured worker traces on the main thread aligned by `performance.timeOrigin` delta. */
export function emitAlignedWorkerTelemetry(
  telemetry: WorkerFrameTelemetry,
  timeOriginOffsetMs = 0,
  options?: { alwaysMark?: boolean }
): void {
  for (const event of telemetry.traces) {
    replayNavigationTrace(
      {
        name: event.name,
        timestamp: alignWorkerTimestamp(event.timestamp, timeOriginOffsetMs),
        detail:
          event.name === 'render:end' && event.detail.layer === 'scene'
            ? { ...event.detail, sceneMs: telemetry.phases.sceneMs, renderThread: 'worker' }
            : { ...event.detail, renderThread: 'worker' }
      },
      options
    )
  }
}

/** Projects a worker frame's telemetry payload onto the profiler HUD's {@link RemoteSceneMetrics}. */
export function toRemoteSceneMetrics(telemetry: WorkerFrameTelemetry): RemoteSceneMetrics {
  return {
    sceneMs: telemetry.phases.sceneMs,
    flushMs: telemetry.phases.flushMs,
    totalNodes: telemetry.totalNodes,
    culledNodes: telemetry.culledNodes,
    drawCalls: telemetry.drawCalls,
    gpuTimeMs: telemetry.gpuTimeMs,
    scenePictureCacheHit: telemetry.scenePictureCacheHit,
    scenePictureMode: telemetry.scenePictureMode,
    scenePictureMissReason: telemetry.scenePictureMissReason,
    jobsSubmitted: telemetry.tiles.jobsSubmitted,
    overBudgetJobs: telemetry.tiles.overBudgetJobs,
    deadlineOverruns: telemetry.tiles.deadlineOverruns,
    deadlineOverrunMs: telemetry.tiles.deadlineOverrunMs,
    cancelledJobs: telemetry.tiles.cancelledJobs,
    remainingJobs: telemetry.tiles.remaining,
    tileCacheEntries: telemetry.tiles.tileCacheEntries,
    tileCacheBytes: telemetry.tiles.tileCacheBytes
  }
}

/**
 * Pushes remote scene metrics onto the matching pane's local overlay renderer when `target` is
 * provided (`target !== undefined`), or onto every local `SkiaRenderer` registered on `renderers`.
 */
export function syncRemoteSceneProfilerMetrics(
  renderers: readonly CanvasRenderer[],
  metrics: RemoteSceneMetrics | null,
  target?: CanvasRenderer | null
): void {
  if (target !== undefined) {
    if (target && isLocalCanvasRenderer(target)) target.profiler.setRemoteSceneMetrics(metrics)
    return
  }
  for (const renderer of renderers) {
    if (isLocalCanvasRenderer(renderer)) {
      renderer.profiler.setRemoteSceneMetrics(metrics)
    }
  }
}

/** Picks the first remaining remote renderer's metrics when another remote surface detaches. */
export function fallbackRemoteSceneMetrics(
  renderers: readonly CanvasRenderer[]
): RemoteSceneMetrics | null {
  for (const renderer of renderers) {
    if (!isLocalCanvasRenderer(renderer) && renderer.profiler.latestMetrics) {
      return renderer.profiler.latestMetrics
    }
  }
  return null
}
