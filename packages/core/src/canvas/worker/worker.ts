import type { CanvasWorkerEndpoint } from './protocol'
import { createCanvasWorkerRuntime } from './runtime'

function createSelfWorkerEndpoint(): CanvasWorkerEndpoint {
  return {
    get onmessage() {
      return self.onmessage
    },
    set onmessage(handler) {
      self.onmessage = handler
    },
    get onmessageerror() {
      return self.onmessageerror
    },
    set onmessageerror(handler) {
      self.onmessageerror = handler
    },
    postMessage(message: unknown, transfer?: Transferable[]) {
      if (transfer?.length) self.postMessage(message, { transfer })
      else self.postMessage(message)
    },
    close() {
      self.close()
    }
  }
}

if (typeof self !== 'undefined') {
  createCanvasWorkerRuntime(createSelfWorkerEndpoint(), {
    onDispose: () => self.close()
  })
}
