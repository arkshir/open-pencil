import { noop } from 'es-toolkit'

import type { CanvasKit, Surface } from '@open-pencil/canvaskit'
import { expectDefined } from '@open-pencil/test-support/assert'

import type {
  CanvasWorkerEndpoint,
  WorkerAllocatedSurface,
  WorkerEvent,
  WorkerSurfaceAllocator
} from '#core/canvas/worker'

/** Paired in-memory endpoints that enforce `structuredClone` and `Transferable` detachment. */
export function createStructuredClonePortPair() {
  let closed = false
  let terminated = false
  let holdWorkerEvents = false
  const heldEvents: unknown[] = []

  const isStopped = () => closed || terminated

  function deliver(target: CanvasWorkerEndpoint, cloned: unknown) {
    if (isStopped()) return
    queueMicrotask(() => {
      if (isStopped()) return
      target.onmessage?.(new MessageEvent<unknown>('message', { data: cloned }))
    })
  }

  function makeEndpoint(onSend: (cloned: unknown) => void): CanvasWorkerEndpoint {
    return {
      onmessage: null,
      onmessageerror: null,
      onerror: null,
      postMessage(message: unknown, transfer?: Transferable[]) {
        if (isStopped()) return
        onSend(structuredClone(message, transfer?.length ? { transfer } : undefined))
      },
      start: noop,
      close() {
        closed = true
      },
      terminate() {
        terminated = true
      }
    }
  }

  const hostEndpoint = makeEndpoint((cloned) => deliver(workerEndpoint, cloned))
  const workerEndpoint = makeEndpoint((cloned) => {
    if (holdWorkerEvents) {
      heldEvents.push(cloned)
      return
    }
    deliver(hostEndpoint, cloned)
  })

  return {
    hostEndpoint,
    workerEndpoint,
    isClosed: () => closed,
    isTerminated: () => terminated,
    /** Holds outbound worker events in memory until `releaseWorkerEvents()` is called. */
    pauseWorkerEvents() {
      holdWorkerEvents = true
    },
    releaseWorkerEvents() {
      holdWorkerEvents = false
      for (const item of heldEvents.splice(0)) deliver(hostEndpoint, item)
    },
    /** Injects a cloned event straight into the host endpoint for stale-ack and fault tests. */
    injectWorkerEvent(event: WorkerEvent) {
      deliver(hostEndpoint, structuredClone(event))
    },
    /** Fires an ErrorEvent on the host endpoint to simulate a crashed worker. */
    injectWorkerError(message: string) {
      queueMicrotask(() => {
        if (terminated) return
        hostEndpoint.onerror?.(new ErrorEvent('error', { message }))
      })
    }
  }
}

/** CPU CanvasKit surface allocator for headless Bun worker loopback tests. */
export function createHeadlessWorkerSurfaceAllocator() {
  let latestSurface: Surface | null = null
  let latestWidth = 0
  let latestHeight = 0
  let contextReleases = 0
  let createCalls = 0
  let resizeCalls = 0

  function allocate(
    ck: CanvasKit,
    widthInput: number,
    heightInput: number,
    sameContext: boolean
  ): WorkerAllocatedSurface | null {
    const width = Math.max(1, Math.round(widthInput))
    const height = Math.max(1, Math.round(heightInput))
    const surface = ck.MakeSurface(width, height)
    if (!surface) return null
    latestSurface = surface
    latestWidth = width
    latestHeight = height
    let released = false
    return {
      surface,
      glContext: null,
      presentation: 'srgb',
      sameContext,
      releaseContext() {
        if (released) return
        released = true
        contextReleases++
      }
    }
  }

  const allocator: WorkerSurfaceAllocator = {
    create(ck, request) {
      createCalls++
      return allocate(ck, request.width, request.height, false)
    },
    resize(ck, _current, request) {
      resizeCalls++
      return allocate(ck, request.width, request.height, true)
    }
  }

  return {
    allocator,
    getLatestSurface: () => latestSurface,
    getSize: () => ({ width: latestWidth, height: latestHeight }),
    getCounts: () => ({ createCalls, resizeCalls, contextReleases })
  }
}

/** Reads a full surface as RGBA_8888 unpremultiplied sRGB bytes. */
export function readSurfaceRGBA(
  ck: CanvasKit,
  surface: Surface,
  width: number,
  height: number
): Uint8Array {
  const bytes = expectDefined(
    surface.getCanvas().readPixels(0, 0, {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB
    }),
    'readPixels result'
  )
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice()
}

/** Encodes a tiny deterministic 8×8 PNG for image transfer and parity tests. */
export function makeTestPNG(ck: CanvasKit): Uint8Array {
  const surface = expectDefined(ck.MakeSurface(8, 8), 'png surface')
  const paint = new ck.Paint()
  try {
    const canvas = surface.getCanvas()
    canvas.clear(ck.Color4f(0.1, 0.8, 0.2, 1))
    paint.setColor(ck.Color4f(0.95, 0.85, 0.1, 1))
    canvas.drawRect(ck.XYWHRect(0, 0, 4, 4), paint)
    canvas.drawRect(ck.XYWHRect(4, 4, 4, 4), paint)
    surface.flush()
    const snapshot = surface.makeImageSnapshot()
    try {
      return expectDefined(snapshot.encodeToBytes(), 'encoded png').slice()
    } finally {
      snapshot.delete()
    }
  } finally {
    paint.delete()
    surface.dispose()
  }
}
