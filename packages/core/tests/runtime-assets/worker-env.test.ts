import { describe, expect, spyOn, test } from 'bun:test'

import { IS_BROWSER, isWebRuntime } from '#core/constants'
import { BundledFonts } from '#core/text/font/bundled'
import { LocalFonts } from '#core/text/font/local'
import { FontManager } from '#core/text/font/manager'
import { WebFontResolver } from '#core/text/web-font/resolver'

async function withWorkerGlobalScope<T>(run: () => T | Promise<T>): Promise<T> {
  const previous: unknown = Reflect.get(globalThis, 'WorkerGlobalScope')
  function FakeWorkerGlobalScope() {
    // Marker constructor matching browser WorkerGlobalScope instanceof checks.
  }
  Object.defineProperty(FakeWorkerGlobalScope, Symbol.hasInstance, {
    value: (candidate: unknown) => candidate === globalThis
  })
  Reflect.set(globalThis, 'WorkerGlobalScope', FakeWorkerGlobalScope)
  try {
    return await run()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'WorkerGlobalScope')
    else Reflect.set(globalThis, 'WorkerGlobalScope', previous)
  }
}

describe('worker global scope checks', () => {
  test('treats WorkerGlobalScope as a web runtime without enabling window/document globals', async () => {
    expect(isWebRuntime()).toBe(false)
    await withWorkerGlobalScope(() => {
      expect(IS_BROWSER).toBe(false)
      expect(isWebRuntime()).toBe(true)
      expect(new LocalFonts().accessState()).toBe('unsupported')
      expect(() =>
        new FontManager().registerFontInBrowser('Inter', 'Regular', new ArrayBuffer(8))
      ).not.toThrow()
    })
  })

  test('loads bundled fonts via fetch instead of node:fs in WorkerGlobalScope', async () => {
    const payload = new Uint8Array([0, 1, 0, 0, 42])
    const requested: string[] = []
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async (input: string | URL | Request) => {
          requested.push(
            typeof input === 'string' || input instanceof URL ? String(input) : input.url
          )
          return new Response(payload, {
            status: 200,
            headers: { 'content-type': 'font/ttf' }
          })
        },
        { preconnect: globalThis.fetch.preconnect }
      )
    )
    const bundled = new BundledFonts()
    bundled.setLocator((file) => `https://cdn.example.com/fonts/${file}`)
    try {
      const data = await withWorkerGlobalScope(() => bundled.fetch('/InterVariable.ttf'))
      expect(requested).toEqual(['https://cdn.example.com/fonts/InterVariable.ttf'])
      expect(new Uint8Array(data ?? new ArrayBuffer(0))).toEqual(payload)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  test('refuses unproxied WebFontResolver network fetches in WorkerGlobalScope', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        () => {
          throw new Error('unexpected direct web-font fetch')
        },
        { preconnect: globalThis.fetch.preconnect }
      )
    )
    const resolver = new WebFontResolver()
    try {
      await withWorkerGlobalScope(async () => {
        expect(await resolver.fetchFont(['Roboto'], 'Regular')).toBeNull()
        expect(await resolver.listFamilies('google')).toEqual([])
        expect(await resolver.familyFaces('Roboto')).toEqual([])
      })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
