import { describe, expect, test } from 'bun:test'

import { resolveRenderThread } from '../src/environment'

describe('navigation benchmark environment', () => {
  test('prefers scene canvas data-render-thread and falls back to overlay canvas metadata', () => {
    expect(resolveRenderThread('worker', 'main')).toBe('worker')
    expect(resolveRenderThread('main', 'main')).toBe('main')
    expect(resolveRenderThread(null, 'main')).toBe('main')
    expect(resolveRenderThread(undefined, 'worker')).toBe('worker')
    expect(resolveRenderThread('bogus', 'main')).toBe('main')
    expect(resolveRenderThread(null, null)).toBeNull()
  })
})
