import type { CanvasWorkerEndpoint } from '#core/canvas/worker'

export class EventfulOffscreenCanvas extends EventTarget {
  width = 1
  height = 1
}

export function createCanvasTransferPortPair() {
  let closed = false
  let terminated = false
  const isStopped = () => closed || terminated

  function clonePreservingCanvas(message: unknown): unknown {
    if (
      typeof message === 'object' &&
      message !== null &&
      'canvas' in message &&
      message.canvas instanceof EventfulOffscreenCanvas
    ) {
      const { canvas, ...rest } = message as { canvas: EventfulOffscreenCanvas }
      return { ...structuredClone(rest), canvas }
    }
    return structuredClone(message)
  }

  function deliver(target: CanvasWorkerEndpoint, data: unknown) {
    if (isStopped()) return
    queueMicrotask(() => {
      if (isStopped()) return
      target.onmessage?.(new MessageEvent<unknown>('message', { data }))
    })
  }

  function makeEndpoint(onSend: (data: unknown) => void): CanvasWorkerEndpoint {
    return {
      onmessage: null,
      onmessageerror: null,
      onerror: null,
      postMessage(message: unknown) {
        if (isStopped()) return
        onSend(clonePreservingCanvas(message))
      },
      close() {
        closed = true
      },
      terminate() {
        terminated = true
      }
    }
  }

  const hostEndpoint = makeEndpoint((data) => deliver(workerEndpoint, data))
  const workerEndpoint = makeEndpoint((data) => deliver(hostEndpoint, data))
  return { hostEndpoint, workerEndpoint }
}
