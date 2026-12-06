import { describe, expect, test } from 'bun:test'

import { parseAppRuntimeConfig } from '@/app/runtime/config'

describe('app runtime configuration', () => {
  test('parses supported development and presentation flags once', () => {
    expect(
      parseAppRuntimeConfig(
        '?test&navigation-benchmark&recent-files&no-chrome&no-rulers&collabTransport=test&collabRelay=ws%3A%2F%2Flocalhost%3A4000&canvasWorker=off'
      )
    ).toEqual({
      test: true,
      navigationBenchmark: true,
      recentFiles: true,
      showChrome: false,
      showRulers: false,
      showMinimap: false,
      collaborationTransport: 'test',
      collaborationRelayURL: 'ws://localhost:4000',
      canvasWorker: 'off'
    })
  })

  test('parses canvasWorker=on and falls back to auto for unknown values', () => {
    expect(parseAppRuntimeConfig('?canvasWorker=on').canvasWorker).toBe('on')
    expect(parseAppRuntimeConfig('?canvasWorker=off').canvasWorker).toBe('off')
    expect(parseAppRuntimeConfig('?canvasWorker=maybe').canvasWorker).toBe('auto')
  })

  test('shows the minimap in a test run only when asked', () => {
    expect(parseAppRuntimeConfig('?test&minimap').showMinimap).toBe(true)
  })

  test('uses production-safe defaults for absent or unknown values', () => {
    expect(parseAppRuntimeConfig('?renderer=unknown')).toEqual({
      test: false,
      navigationBenchmark: false,
      recentFiles: false,
      showChrome: true,
      showRulers: true,
      showMinimap: true,
      collaborationTransport: 'default',
      collaborationRelayURL: null,
      canvasWorker: 'auto'
    })
  })
})
