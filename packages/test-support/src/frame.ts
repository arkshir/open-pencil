/** Manual `requestAnimationFrame` queue double shared across Vue and app tests. */
export interface AnimationFrameQueue {
  readonly pending: Map<number, FrameRequestCallback>
  requestAnimationFrame(callback: FrameRequestCallback): number
  cancelAnimationFrame(id: number): void
  draw(): void
}

/** Creates a deterministic animation frame queue whose callbacks run only when `draw()` is called. */
export function createAnimationFrameQueue(): AnimationFrameQueue {
  const pending = new Map<number, FrameRequestCallback>()
  let next = 0
  return {
    pending,
    requestAnimationFrame(callback) {
      const id = ++next
      pending.set(id, callback)
      return id
    },
    cancelAnimationFrame(id) {
      pending.delete(id)
    },
    draw() {
      for (const [id, callback] of pending) {
        pending.delete(id)
        callback(0)
      }
    }
  }
}
