import * as v from 'valibot'

import {
  workerCommandSchema,
  workerEventSchema,
  type motionPlayheadSchema,
  type workerCanvasViewSchema,
  type workerFramePhasesSchema,
  type workerFrameTelemetrySchema,
  type workerGraphDeltaSchema,
  type workerGraphSnapshotSchema,
  type workerLiveImageFrameSchema,
  type workerNavigationTraceEventSchema,
  type workerNodePreviewUpdateSchema,
  type workerNodeUpsertSchema,
  type workerPlaceholdersSchema,
  type workerRenderStateSchema,
  type workerRuntimeAssetsSchema,
  type workerStructureInvalidationSchema,
  type workerTileMemorySchema,
  type workerTileTelemetrySchema
} from './schema'

export type WorkerMotionPlayhead = v.InferOutput<typeof motionPlayheadSchema>
export type WorkerRuntimeAssets = v.InferOutput<typeof workerRuntimeAssetsSchema>
export type WorkerCanvasView = v.InferOutput<typeof workerCanvasViewSchema>
export type WorkerTileMemory = v.InferOutput<typeof workerTileMemorySchema>
export type WorkerPlaceholders = v.InferOutput<typeof workerPlaceholdersSchema>
export type WorkerFramePhases = v.InferOutput<typeof workerFramePhasesSchema>
export type WorkerTileTelemetry = v.InferOutput<typeof workerTileTelemetrySchema>
export type WorkerNavigationTraceEvent = v.InferOutput<typeof workerNavigationTraceEventSchema>
export type WorkerFrameTelemetry = v.InferOutput<typeof workerFrameTelemetrySchema>
export type WorkerNodeUpsert = v.InferOutput<typeof workerNodeUpsertSchema>
export type WorkerNodePreviewUpdate = v.InferOutput<typeof workerNodePreviewUpdateSchema>
export type WorkerStructureInvalidation = v.InferOutput<typeof workerStructureInvalidationSchema>
export type WorkerGraphDelta = v.InferOutput<typeof workerGraphDeltaSchema>
export type WorkerGraphSnapshot = v.InferOutput<typeof workerGraphSnapshotSchema>
export type WorkerRenderState = v.InferOutput<typeof workerRenderStateSchema>
export type WorkerLiveImageFrame = v.InferOutput<typeof workerLiveImageFrameSchema>
export type WorkerCommand = v.InferOutput<typeof workerCommandSchema>
export type WorkerSetLiveImageCommand = Extract<WorkerCommand, { type: 'set-live-image' }>
export type WorkerTransientPreviewCommand = Extract<
  WorkerCommand,
  { type: 'set-transient-preview' | 'delete-transient-preview' | 'clear-transient-previews' }
>
export type WorkerEvent = v.InferOutput<typeof workerEventSchema>
export type WorkerFrameAck = Extract<WorkerEvent, { type: 'frame-ack' }>

/**
 * Minimal bidirectional message endpoint satisfied by `Worker`, `MessagePort`, and in-memory
 * loopback test ports.
 */
export interface CanvasWorkerEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  onmessageerror?: ((event: MessageEvent<unknown>) => void) | null
  onerror?: ((event: ErrorEvent) => void) | null
  start?(): void
  close?(): void
  terminate?(): void
}

/** Injectable factory producing the transport endpoint for a canvas render worker. */
export type CanvasWorkerFactory = () => CanvasWorkerEndpoint

/** Validates an untrusted message received by the canvas render worker. */
export function parseWorkerCommand(data: unknown): WorkerCommand | null {
  const result = v.safeParse(workerCommandSchema, data)
  return result.success ? result.output : null
}

/** Validates an untrusted message received from the canvas render worker. */
export function parseWorkerEvent(data: unknown): WorkerEvent | null {
  const result = v.safeParse(workerEventSchema, data)
  return result.success ? result.output : null
}

/** Whether this runtime exposes both module `Worker` and `OffscreenCanvas`. */
export function supportsCanvasWorker(): boolean {
  return typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
}

/** Whether `canvas` can transfer rendering control to an `OffscreenCanvas` worker. */
export function canTransferCanvas(
  canvas: { transferControlToOffscreen?: unknown } | null | undefined
): boolean {
  return supportsCanvasWorker() && typeof canvas?.transferControlToOffscreen === 'function'
}

/** Starts the default module Web Worker via a relative `.js` URL so Vite, Bun, and `dist/` agree. */
export function createDefaultCanvasWorker(): Worker {
  if (typeof Worker === 'undefined') {
    throw new TypeError('Canvas render workers are unavailable')
  }
  return new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
}
