import { describe, expect, test } from 'bun:test'

import {
  captureNavigationTrace,
  emitNavigationTrace,
  replayNavigationTrace,
  subscribeNavigationTrace,
  type NavigationTraceEvent
} from '#core/profiler'

describe('navigation trace capture and replay', () => {
  test('captures emitted trace events even with no active listeners without leaking to outer subscribers', () => {
    const outer: NavigationTraceEvent[] = []
    const stop = subscribeNavigationTrace((event) => outer.push(event))
    try {
      const captured = captureNavigationTrace(() => {
        emitNavigationTrace('render:start', { layer: 'scene', sceneVersion: 3 })
        emitNavigationTrace('render:end', { layer: 'scene', sceneVersion: 3, flushMs: 1.25 })
        return 'ok'
      })

      expect(captured.value).toBe('ok')
      expect(captured.events).toHaveLength(2)
      expect(captured.events[0].name).toBe('render:start')
      expect(captured.events[0].detail).toEqual({ layer: 'scene', sceneVersion: 3 })
      expect(captured.events[1].name).toBe('render:end')
      expect(captured.events[1].detail).toEqual({ layer: 'scene', sceneVersion: 3, flushMs: 1.25 })
      expect(outer).toHaveLength(0)

      emitNavigationTrace('viewport:changed', { zoom: 2 })
      expect(outer).toHaveLength(1)
      expect(outer[0].name).toBe('viewport:changed')
    } finally {
      stop()
    }
  })

  test('captures with zero listeners registered and replays with aligned startTime marks', () => {
    const captured = captureNavigationTrace(() => {
      emitNavigationTrace('tiles:coverage-complete', { level: 0, sceneVersion: 4 })
    })
    expect(captured.events).toHaveLength(1)

    const marks: Array<{ name: string; options: PerformanceMarkOptions | undefined }> = []
    const originalMark = performance.mark.bind(performance)
    performance.mark = ((name: string, options?: PerformanceMarkOptions) => {
      marks.push({ name, options })
      return originalMark(name, options)
    }) as typeof performance.mark

    const received: NavigationTraceEvent[] = []
    try {
      // No listeners and alwaysMark omitted: skips emitting idle User Timing marks.
      replayNavigationTrace({
        name: 'render:start',
        timestamp: 250,
        detail: { layer: 'scene' }
      })
      expect(marks).toHaveLength(0)

      // With alwaysMark enabled (e.g. profiler HUD active): records aligned mark clamped to >= 0.
      replayNavigationTrace(
        { name: 'render:end', timestamp: -5, detail: { layer: 'scene' } },
        { alwaysMark: true }
      )
      expect(marks).toHaveLength(1)
      expect(marks[0]).toEqual({
        name: 'openpencil:render:end',
        options: { startTime: 0, detail: { layer: 'scene' } }
      })

      // With an active subscriber: delivers exact event and records aligned User Timing mark.
      const stop = subscribeNavigationTrace((event) => received.push(event))
      try {
        replayNavigationTrace({
          name: 'tiles:coverage-complete',
          timestamp: 4123.5,
          detail: { level: 0, sceneVersion: 4, renderThread: 'worker' }
        })
      } finally {
        stop()
      }

      expect(received).toEqual([
        {
          name: 'tiles:coverage-complete',
          timestamp: 4123.5,
          detail: { level: 0, sceneVersion: 4, renderThread: 'worker' }
        }
      ])
      expect(marks[1]).toEqual({
        name: 'openpencil:tiles:coverage-complete',
        options: {
          startTime: 4123.5,
          detail: { level: 0, sceneVersion: 4, renderThread: 'worker' }
        }
      })
    } finally {
      performance.mark = originalMark
    }
  })
})
