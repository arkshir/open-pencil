import type { Page } from '@playwright/test'

/** Active thread driving scene canvas rendering recorded in `environment.json`. */
export type BenchmarkRenderThread = 'worker' | 'main'

function parseRenderThread(value: string | null | undefined): BenchmarkRenderThread | null {
  return value === 'worker' || value === 'main' ? value : null
}

/** Resolves the active render thread from scene canvas metadata, falling back to the overlay canvas. */
export function resolveRenderThread(
  sceneThread: string | null | undefined,
  overlayThread?: string | null
): BenchmarkRenderThread | null {
  return parseRenderThread(sceneThread) ?? parseRenderThread(overlayThread)
}

/** Reads `data-render-thread` from the page's scene canvas (or overlay canvas fallback). */
export async function readActiveRenderThread(page: Page): Promise<BenchmarkRenderThread> {
  const attrs = await page.evaluate(() => ({
    scene:
      document
        .querySelector<HTMLCanvasElement>('[data-test-id="scene-canvas-element"]')
        ?.getAttribute('data-render-thread') ?? null,
    overlay:
      document
        .querySelector<HTMLCanvasElement>('[data-test-id="canvas-element"]')
        ?.getAttribute('data-render-thread') ?? null
  }))
  const resolved = resolveRenderThread(attrs.scene, attrs.overlay)
  if (!resolved) {
    throw new Error(
      `Unable to read active renderThread from canvas data-render-thread metadata: ${JSON.stringify(attrs)}`
    )
  }
  return resolved
}
