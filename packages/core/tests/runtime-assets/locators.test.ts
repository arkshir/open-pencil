import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'

import { corePackagePath } from '#core-tests/helpers/paths'

import { getCanvasKitLocator, locateCanvasKitFile, setCanvasKitLocator } from '#core/canvaskit'
import { FontManager } from '#core/text/font/manager'

function assetFontFiles(): string[] {
  return readdirSync(corePackagePath('assets'))
    .filter((name) => name.endsWith('.ttf') || name.endsWith('.woff2'))
    .sort()
}

async function withGlobalProperty<T>(
  name: string,
  value: unknown,
  run: () => T | Promise<T>
): Promise<T> {
  const previous: unknown = Reflect.get(globalThis, name)
  Reflect.set(globalThis, name, value)
  try {
    return await run()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, name)
    else Reflect.set(globalThis, name, previous)
  }
}

describe('runtime asset locator readback', () => {
  test('reads back the CanvasKit locator and resolves relative, absolute, and worker URLs', async () => {
    const initial = getCanvasKitLocator()
    try {
      expect(locateCanvasKitFile()).toMatch(/^file:\/\/.*canvaskit\.wasm$/)

      const custom = (file: string) => `./assets/hashed-${file}`
      setCanvasKitLocator(custom)
      expect(getCanvasKitLocator()).toBe(custom)
      expect(locateCanvasKitFile('canvaskit.wasm')).toBe('./assets/hashed-canvaskit.wasm')
      expect(locateCanvasKitFile('canvaskit.wasm', 'https://app.example.com/sub/index.html')).toBe(
        'https://app.example.com/sub/assets/hashed-canvaskit.wasm'
      )

      await withGlobalProperty('location', { href: 'https://open-pencil.localhost/doc/1' }, () => {
        expect(locateCanvasKitFile()).toBe(
          'https://open-pencil.localhost/doc/assets/hashed-canvaskit.wasm'
        )
      })

      setCanvasKitLocator(() => 'https://cdn.example.com/ck.wasm')
      expect(locateCanvasKitFile('canvaskit.wasm', 'https://app.example.com/sub/index.html')).toBe(
        'https://cdn.example.com/ck.wasm'
      )

      // Passing null restores the default locator, which resolves to site-root in WorkerGlobalScope.
      setCanvasKitLocator(null)
      function FakeWorkerGlobalScope() {
        // Marker constructor matching WorkerGlobalScope instanceof checks.
      }
      Object.defineProperty(FakeWorkerGlobalScope, Symbol.hasInstance, {
        value: (candidate: unknown) => candidate === globalThis
      })
      await withGlobalProperty('WorkerGlobalScope', FakeWorkerGlobalScope, () => {
        expect(locateCanvasKitFile('canvaskit.wasm')).toBe('/canvaskit.wasm')
        expect(locateCanvasKitFile('canvaskit.wasm', 'https://app.example.com/editor/')).toBe(
          'https://app.example.com/canvaskit.wasm'
        )
      })
    } finally {
      setCanvasKitLocator(initial)
    }
  })

  test('reads back all bundled font asset URLs including stand-ins and section title font', () => {
    const manager = new FontManager()
    const files = assetFontFiles()
    expect(files).toContain('CaveatVariable.woff2')
    expect(files).toContain('Inter-SemiBold.ttf')

    const custom = (file: string) => `/base/assets/${file}?v=1`
    manager.setBundledFontLocator(custom)
    expect(manager.getBundledFontLocator()).toBe(custom)
    expect(manager.locateBundledFont('/Inter-SemiBold.ttf', 'https://app.example.com/doc/')).toBe(
      'https://app.example.com/base/assets/Inter-SemiBold.ttf?v=1'
    )

    const urls = manager.bundledFontURLs('https://app.example.com/doc/')
    expect(Object.keys(urls).sort()).toEqual(files)
    expect(urls['CaveatVariable.woff2']).toBe(
      'https://app.example.com/base/assets/CaveatVariable.woff2?v=1'
    )
    expect(urls['Inter-SemiBold.ttf']).toBe(
      'https://app.example.com/base/assets/Inter-SemiBold.ttf?v=1'
    )
    expect(urls['InterVariable.ttf']).toBe(
      'https://app.example.com/base/assets/InterVariable.ttf?v=1'
    )

    manager.setBundledFontLocator(null)
    expect(manager.locateBundledFont('InterVariable.ttf')).toBe('/InterVariable.ttf')
  })

  test('returns the raw relative URL when baseURL is non-hierarchical such as about:blank', () => {
    const manager = new FontManager()
    manager.setBundledFontLocator((file) => `/assets/${file}`)
    expect(manager.locateBundledFont('InterVariable.ttf', 'about:blank')).toBe(
      '/assets/InterVariable.ttf'
    )
  })
})
