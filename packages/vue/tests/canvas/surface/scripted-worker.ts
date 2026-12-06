import { noop } from 'es-toolkit'
import { Window } from 'happy-dom'

import type {
  CanvasWorkerEndpoint,
  WorkerCommand,
  WorkerEvent
} from '@open-pencil/core/canvas/worker'
import { asDouble } from '@open-pencil/test-support/doubles'

class FakeOffscreenCanvas {
  width = 1
  height = 1
}

export function createScriptedWorker(
  onCommand?: (command: WorkerCommand, send: (event: WorkerEvent) => void) => void
) {
  const received: WorkerCommand[] = []
  let terminated = false
  const queue = (fn: () => void) =>
    queueMicrotask(() => {
      if (!terminated) fn()
    })
  const send = (event: WorkerEvent) =>
    queue(() =>
      endpoint.onmessage?.(new MessageEvent<unknown>('message', { data: structuredClone(event) }))
    )
  const endpoint: CanvasWorkerEndpoint = {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    postMessage(message: unknown) {
      if (terminated) return
      const command = message as WorkerCommand
      received.push(command)
      onCommand?.(command, send)
    },
    start: noop,
    close: noop,
    terminate() {
      terminated = true
    }
  }
  return {
    endpoint,
    received,
    send,
    isTerminated: () => terminated,
    crash: (message: string) =>
      queue(() => endpoint.onerror?.(new ErrorEvent('error', { message }))),
    messageError: () =>
      queue(() => endpoint.onmessageerror?.(new MessageEvent<unknown>('messageerror')))
  }
}

const MOCK_RECT = asDouble<DOMRect>({
  left: 0,
  top: 0,
  right: 200,
  bottom: 100,
  width: 200,
  height: 100,
  x: 0,
  y: 0,
  toJSON: () => ({})
})

export async function withDOMGlobals<T>(
  fn: (ctx: {
    createCanvas: () => { canvas: HTMLCanvasElement; transferCount: () => number }
    setVisibility: (state: 'visible' | 'hidden') => void
    setDeviceMemory: (value: unknown) => void
  }) => Promise<T>
): Promise<T> {
  const happy = new Window({ url: 'https://open-pencil.test/' })
  let visibility: 'visible' | 'hidden' = 'visible'
  Object.defineProperty(happy.document, 'visibilityState', {
    configurable: true,
    get: () => visibility
  })
  const overrides: Record<string, unknown> = {
    window: happy.window,
    document: happy.document,
    navigator: happy.navigator,
    location: happy.window.location,
    getComputedStyle: happy.window.getComputedStyle.bind(happy.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0))
      return 1
    },
    cancelAnimationFrame: noop,
    OffscreenCanvas: FakeOffscreenCanvas,
    Worker: noop,
    ResizeObserver: class {
      observe = noop
      unobserve = noop
      disconnect = noop
    }
  }
  const prev = Object.fromEntries(
    Object.keys(overrides).map((key) => [key, Reflect.get(globalThis, key)])
  )
  Object.assign(globalThis, overrides)

  try {
    return await fn({
      createCanvas() {
        const canvas = asDouble<HTMLCanvasElement>(happy.document.createElement('canvas'))
        let transfers = 0
        canvas.getBoundingClientRect = () => MOCK_RECT
        Object.defineProperty(canvas, 'transferControlToOffscreen', {
          configurable: true,
          value: () => {
            if (transfers > 0) throw new DOMException('Already transferred', 'InvalidStateError')
            transfers++
            return asDouble<OffscreenCanvas>(new FakeOffscreenCanvas())
          }
        })
        return { canvas, transferCount: () => transfers }
      },
      setVisibility(state) {
        visibility = state
        happy.document.dispatchEvent(new happy.window.Event('visibilitychange'))
      },
      setDeviceMemory(value) {
        Object.defineProperty(happy.navigator, 'deviceMemory', {
          configurable: true,
          value
        })
      }
    })
  } finally {
    Object.assign(globalThis, prev)
    await happy.close()
  }
}

export function createAutoBootWorker(options?: {
  attachError?: string
  restoreError?: string
  holdFirstAttach?: (release: () => void) => void
  onAttach?: (surfaceId: string) => void
}) {
  let attaches = 0
  return createScriptedWorker((command, send) => {
    if (command.type === 'bootstrap') {
      send({ type: 'bootstrap-ready', requestId: command.requestId, workerTimeOrigin: 0 })
    } else if (command.type === 'attach-surface') {
      attaches++
      options?.onAttach?.(command.surfaceId)
      const reply = () =>
        send(
          options?.attachError
            ? {
                type: 'surface-error',
                requestId: command.requestId,
                surfaceId: command.surfaceId,
                error: options.attachError
              }
            : {
                type: 'surface-ready',
                requestId: command.requestId,
                surfaceId: command.surfaceId,
                presentation: 'srgb'
              }
        )
      if (attaches === 1 && options?.holdFirstAttach) options.holdFirstAttach(reply)
      else reply()
    } else if (command.type === 'restore-surface' && options?.restoreError) {
      send({
        type: 'surface-error',
        requestId: command.requestId,
        surfaceId: command.surfaceId,
        error: options.restoreError
      })
    }
  })
}
