export const NAVIGATION_TRACE_EVENT_NAMES = [
  'wheel:received',
  'wheel:flush',
  'viewport:changed',
  'render:requested',
  'render:start',
  'render:end',
  'backing:preview',
  'backing:build',
  'backing:crisp',
  'animation:frame',
  'main:long-task',
  'navigation:phase',
  'tiles:coverage-complete'
] as const

export type NavigationTraceEventName = (typeof NAVIGATION_TRACE_EVENT_NAMES)[number]

export interface NavigationTraceEvent {
  name: NavigationTraceEventName
  timestamp: number
  detail: Record<string, number | string | boolean | null>
}

export interface RecordedWheelSample {
  timeMs: number
  deltaX: number
  deltaY: number
  deltaMode: number
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  clientX: number
  clientY: number
  cancelable: boolean
  directionInvertedFromDevice?: boolean
}

export type NavigationTraceListener = (event: NavigationTraceEvent) => void

const listeners = new Set<NavigationTraceListener>()
let activeCapture: NavigationTraceEvent[] | null = null

function timestamp(): number {
  return typeof performance === 'undefined' ? 0 : performance.now()
}

export function emitNavigationTrace(
  name: NavigationTraceEventName,
  detail: NavigationTraceEvent['detail'] = {}
): void {
  if (activeCapture !== null) {
    activeCapture.push({ name, timestamp: timestamp(), detail })
    return
  }
  if (listeners.size === 0) return
  const event = { name, timestamp: timestamp(), detail }
  if (typeof performance !== 'undefined') {
    performance.mark(`openpencil:${name}`, { detail })
  }
  for (const listener of listeners) listener(event)
}

/**
 * Captures every trace emitted synchronously during `fn` without requiring an active subscriber or
 * notifying outer listeners (preventing duplicate delivery when worker runtimes run in-process).
 */
export function captureNavigationTrace<T>(fn: () => T): {
  value: T
  events: NavigationTraceEvent[]
} {
  const previous = activeCapture
  const events: NavigationTraceEvent[] = []
  activeCapture = events
  try {
    return { value: fn(), events }
  } finally {
    activeCapture = previous
  }
}

/**
 * Emits a pre-timestamped trace event (for example, relayed from the canvas render worker after
 * `performance.timeOrigin` alignment) as an `openpencil:*` User Timing mark and to subscribers.
 */
export function replayNavigationTrace(
  event: NavigationTraceEvent,
  options?: { alwaysMark?: boolean }
): void {
  if (listeners.size === 0 && !options?.alwaysMark) return
  if (typeof performance !== 'undefined') {
    performance.mark(`openpencil:${event.name}`, {
      startTime: Math.max(0, event.timestamp),
      detail: event.detail
    })
  }
  for (const listener of listeners) listener(event)
}

export function subscribeNavigationTrace(listener: NavigationTraceListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
