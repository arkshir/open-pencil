import { IS_BROWSER } from '@/constants'

export type CollaborationTransportMode = 'default' | 'test'
export type CanvasWorkerConfigMode = 'auto' | 'on' | 'off'

export interface AppRuntimeConfig {
  test: boolean
  navigationBenchmark: boolean
  recentFiles: boolean
  showChrome: boolean
  showRulers: boolean
  /** Test runs show the minimap only when asked with `minimap`, so their captures stay as drawn. */
  showMinimap: boolean
  collaborationTransport: CollaborationTransportMode
  collaborationRelayURL: string | null
  canvasWorker: CanvasWorkerConfigMode
}

function parseCanvasWorkerMode(value: string | null): CanvasWorkerConfigMode {
  if (value === 'on' || value === 'off') return value
  return 'auto'
}

export function parseAppRuntimeConfig(search: string): AppRuntimeConfig {
  const params = new URLSearchParams(search)
  return {
    test: params.has('test'),
    navigationBenchmark: params.has('navigation-benchmark'),
    recentFiles: params.has('recent-files'),
    showChrome: !params.has('no-chrome'),
    showRulers: !params.has('no-rulers'),
    showMinimap: !params.has('test') || params.has('minimap'),
    collaborationTransport: params.get('collabTransport') === 'test' ? 'test' : 'default',
    collaborationRelayURL: params.get('collabRelay'),
    canvasWorker: parseCanvasWorkerMode(params.get('canvasWorker'))
  }
}

export const appRuntimeConfig = parseAppRuntimeConfig(IS_BROWSER ? window.location.search : '')
