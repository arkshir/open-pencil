import { describe, expect, test } from 'bun:test'

import { noop } from 'es-toolkit'
import { Window } from 'happy-dom'
import type { createRendererFromJSON } from 'shaders/core'
import { effectScope, nextTick, reactive, ref } from 'vue'

import { createDefaultEditorState, createEditor } from '@open-pencil/core'
import type { WorkerLiveImageFrame } from '@open-pencil/core/canvas/worker'
import { SceneGraph } from '@open-pencil/scene-graph'
import {
  createShaderPaint,
  withShaderPaints,
  type ShaderPreset
} from '@open-pencil/scene-graph/shaders'
import { createDeferred } from '@open-pencil/std/async'
import { sleep } from '@open-pencil/std/timing'
import { asDouble } from '@open-pencil/test-support/doubles'

import { useShaderPlayback, type WorkerLiveImageSink } from '#vue/canvas/surface/shader/playback'

const TEST_PRESET: ShaderPreset = {
  components: [{ type: 'SolidColor', props: { color: '#ff0000' } }]
}

class FakeImageBitmap {
  closed = 0
  constructor(
    readonly width: number,
    readonly height: number
  ) {}
  close() {
    this.closed++
  }
}

async function withShaderDOM<T>(
  fn: (env: {
    flushRaf: (timestamp: number) => Promise<void>
    setReducedMotion: (reduced: boolean) => void
    setCreateImageBitmap: (impl: (src: unknown) => Promise<FakeImageBitmap>) => void
    setRgbaPixels: (rgba: Uint8ClampedArray<ArrayBuffer>) => void
  }) => Promise<T>
): Promise<T> {
  const happy = new Window({ url: 'https://open-pencil.test/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ImageBitmap: globalThis.ImageBitmap,
    createImageBitmap: globalThis.createImageBitmap
  }

  let reducedMotion = false
  const mqListeners = new Set<(event: MediaQueryListEvent) => void>()
  happy.window.matchMedia = asDouble<typeof happy.window.matchMedia>((query: string) => ({
    media: query,
    get matches() {
      return query.includes('reduce') ? reducedMotion : false
    },
    addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) =>
      mqListeners.add(cb),
    removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) =>
      mqListeners.delete(cb),
    addListener: (cb: (event: MediaQueryListEvent) => void) => mqListeners.add(cb),
    removeListener: (cb: (event: MediaQueryListEvent) => void) => mqListeners.delete(cb)
  }))

  Object.defineProperty(happy.navigator, 'gpu', { configurable: true, value: {} })

  let rgbaPixels = new Uint8ClampedArray([12, 34, 56, 255])
  const origCreateElement = happy.document.createElement.bind(happy.document)
  happy.document.createElement = ((tag: string) => {
    const el = origCreateElement(tag)
    if (tag === 'canvas') {
      Object.defineProperty(el, 'getContext', {
        configurable: true,
        value: (type: string) => {
          if (type !== '2d') return null
          return {
            clearRect: noop,
            drawImage: noop,
            getImageData: (_x: number, _y: number, width: number, height: number) => {
              const out = new Uint8ClampedArray(width * height * 4)
              for (let i = 0; i < out.length; i += 4) {
                out[i] = rgbaPixels[0] ?? 0
                out[i + 1] = rgbaPixels[1] ?? 0
                out[i + 2] = rgbaPixels[2] ?? 0
                out[i + 3] = rgbaPixels[3] ?? 255
              }
              return { data: out, width, height }
            }
          }
        }
      })
    }
    return el
  }) as typeof happy.document.createElement

  let nextRaf = 1
  const rafs = new Map<number, FrameRequestCallback>()
  let bitmapImpl = (src: unknown) => {
    const canvas = src as { width: number; height: number }
    return Promise.resolve(new FakeImageBitmap(canvas.width || 1, canvas.height || 1))
  }

  happy.window.requestAnimationFrame = asDouble<typeof happy.window.requestAnimationFrame>(
    (cb: FrameRequestCallback) => {
      const id = nextRaf++
      rafs.set(id, cb)
      return id
    }
  )
  happy.window.cancelAnimationFrame = asDouble<typeof happy.window.cancelAnimationFrame>(
    (id: number) => {
      rafs.delete(id)
    }
  )

  Object.assign(globalThis, {
    window: happy.window,
    document: happy.document,
    navigator: happy.navigator,
    requestAnimationFrame: happy.window.requestAnimationFrame,
    cancelAnimationFrame: happy.window.cancelAnimationFrame,
    ImageBitmap: FakeImageBitmap,
    createImageBitmap: (src: unknown) => bitmapImpl(src)
  })

  try {
    return await fn({
      async flushRaf(timestamp: number) {
        const entries = [...rafs.entries()]
        rafs.clear()
        for (const [, cb] of entries) cb(timestamp)
        await sleep(5)
      },
      setReducedMotion(reduced: boolean) {
        reducedMotion = reduced
        for (const cb of mqListeners) {
          cb(asDouble<MediaQueryListEvent>({ matches: reduced }))
        }
      },
      setCreateImageBitmap(impl) {
        bitmapImpl = impl
      },
      setRgbaPixels(rgba) {
        rgbaPixels = rgba
      }
    })
  } finally {
    Object.assign(globalThis, prev)
    await happy.close()
  }
}

function createEditorWithShader() {
  const graph = new SceneGraph()
  const pageId = graph.getPages()[0].id
  const editor = createEditor({ graph, state: reactive(createDefaultEditorState(pageId)) })
  const { paint, shader } = createShaderPaint(TEST_PRESET)
  const node = editor.graph.createNode('RECTANGLE', pageId, {
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    fills: [paint]
  })
  editor.graph.updateNode(node.id, { pluginData: withShaderPaints(node, [paint], [shader]) })
  return { editor, nodeId: node.id, hash: shader.image }
}

describe('useShaderPlayback worker frame forwarding and cleanup', () => {
  test('forwards ImageBitmap frames, falls back to RGBA on failure, and clears live images on off-page, reduced motion, layer close, and stop', async () => {
    await withShaderDOM(async (env) => {
      const { editor, nodeId, hash } = createEditorWithShader()
      const onPage = ref(true)
      const calls: Array<{ hash: string; frame: WorkerLiveImageFrame | null; nodeIds: string[] }> =
        []
      let supportsBitmap = true
      let acceptBitmap = true
      let disposedRenderers = 0

      const sink: WorkerLiveImageSink = {
        get supportsBitmap() {
          return supportsBitmap
        },
        markBitmapUnsupported() {
          supportsBitmap = false
        },
        setLiveImage(imageHash, frame, nodeIds) {
          if (frame?.kind === 'bitmap' && !acceptBitmap) {
            frame.bitmap.close()
            return 'transfer-failed'
          }
          calls.push({ hash: imageHash, frame, nodeIds: [...nodeIds] })
          return 'sent'
        }
      }

      const loadShaders = async () => ({
        createRendererFromJSON: () =>
          asDouble<ReturnType<typeof createRendererFromJSON>>({
            initialize: async () => undefined,
            renderFrame: async () => undefined,
            dispose: () => {
              disposedRenderers++
            }
          })
      })

      const scope = effectScope()
      scope.run(() => {
        useShaderPlayback({
          editor,
          getRenderer: () => null,
          getWorkerSink: () => sink,
          getView: () => editor.state,
          getViewport: () => ({ width: 200, height: 200 }),
          onPage: () => onPage.value,
          markDirty: noop,
          loadShaders
        })
      })

      try {
        // Enter live preview -> starts player and forwards transferable ImageBitmap.
        editor.startPlay()
        await nextTick()
        await sleep(5)

        await env.flushRaf(100)
        expect(calls.at(-1)?.hash).toBe(hash)
        expect(calls.at(-1)?.frame?.kind).toBe('bitmap')
        expect(calls.at(-1)?.nodeIds).toEqual([nodeId])

        // Scrolling canvas off-page clears the worker's live image entry.
        onPage.value = false
        await nextTick()
        expect(calls.at(-1)).toEqual({
          hash,
          frame: null,
          nodeIds: [nodeId]
        })

        // Scrolling back onto the page resumes; when bitmap transfer fails, switches to RGBA fallback.
        onPage.value = true
        acceptBitmap = false
        env.setRgbaPixels(new Uint8ClampedArray([200, 100, 50, 255]))
        await nextTick()
        await env.flushRaf(200)
        expect(supportsBitmap).toBe(false)

        await env.flushRaf(300)
        const rgbaCall = calls.at(-1)
        expect(rgbaCall?.frame?.kind).toBe('rgba')
        if (rgbaCall?.frame?.kind === 'rgba') {
          expect(Array.from(rgbaCall.frame.pixels.slice(0, 4))).toEqual([200, 100, 50, 255])
        }

        // Enabling reduced motion stops playback and clears live image.
        env.setReducedMotion(true)
        await nextTick()
        expect(calls.at(-1)).toEqual({ hash, frame: null, nodeIds: [nodeId] })
        expect(disposedRenderers).toBe(1)

        // Disable reduced motion -> plays again; late-resolving bitmap after stopPlay closes cleanly.
        supportsBitmap = true
        acceptBitmap = true
        env.setReducedMotion(false)
        await nextTick()
        await sleep(5)
        await env.flushRaf(400)
        expect(calls.at(-1)?.frame?.kind).toBe('bitmap')

        const deferred = createDeferred<FakeImageBitmap>()
        env.setCreateImageBitmap(() => deferred.promise)
        const countBeforeLate = calls.length
        await env.flushRaf(500)
        editor.stopPlay()
        await nextTick()
        expect(calls.at(-1)).toEqual({ hash, frame: null, nodeIds: [nodeId] })
        const countAfterStop = calls.length
        const staleBitmap = new FakeImageBitmap(10, 10)
        deferred.resolve(staleBitmap)
        await sleep(5)
        expect(staleBitmap.closed).toBe(1)
        expect(calls.length).toBe(countAfterStop)
        expect(countAfterStop).toBeGreaterThan(countBeforeLate)

        // Restart preview, then close/delete shader layer -> clears live image entry cleanly.
        env.setCreateImageBitmap(() => Promise.resolve(new FakeImageBitmap(10, 10)))
        editor.startPlay()
        await nextTick()
        await sleep(5)
        await env.flushRaf(600)
        expect(calls.at(-1)?.frame?.kind).toBe('bitmap')

        editor.graph.deleteNode(nodeId)
        editor.requestRender()
        await nextTick()
        expect(calls.at(-1)).toEqual({ hash, frame: null, nodeIds: [nodeId] })
        expect(disposedRenderers).toBe(3)
      } finally {
        scope.stop()
        editor.dispose()
      }
    })
  })

  test('falls back to RGBA when createImageBitmap rejects and clears live image on scope disposal', async () => {
    await withShaderDOM(async (env) => {
      const { editor, nodeId, hash } = createEditorWithShader()
      const calls: Array<{ hash: string; frame: WorkerLiveImageFrame | null; nodeIds: string[] }> =
        []
      let supportsBitmap = true
      const sink: WorkerLiveImageSink = {
        get supportsBitmap() {
          return supportsBitmap
        },
        markBitmapUnsupported() {
          supportsBitmap = false
        },
        setLiveImage(imageHash, frame, nodeIds) {
          calls.push({ hash: imageHash, frame, nodeIds: [...nodeIds] })
          return 'sent'
        }
      }
      env.setCreateImageBitmap(() => Promise.reject(new Error('WebGPU copy rejected')))
      env.setRgbaPixels(new Uint8ClampedArray([10, 20, 30, 255]))

      const scope = effectScope()
      scope.run(() => {
        useShaderPlayback({
          editor,
          getRenderer: () => null,
          getWorkerSink: () => sink,
          getView: () => editor.state,
          getViewport: () => ({ width: 200, height: 200 }),
          onPage: () => true,
          markDirty: noop,
          loadShaders: async () => ({
            createRendererFromJSON: () =>
              asDouble<ReturnType<typeof createRendererFromJSON>>({
                initialize: async () => undefined,
                renderFrame: async () => undefined,
                dispose: noop
              })
          })
        })
      })

      try {
        editor.startPlay()
        await nextTick()
        await sleep(5)
        await env.flushRaf(100)
        expect(supportsBitmap).toBe(false)

        await env.flushRaf(200)
        expect(calls.at(-1)?.frame?.kind).toBe('rgba')

        scope.stop()
        expect(calls.at(-1)).toEqual({ hash, frame: null, nodeIds: [nodeId] })
      } finally {
        scope.stop()
        editor.dispose()
      }
    })
  })

  test('does not downgrade bitmap support on transient skipped delivery and re-pushes immediately after resetLiveFrames', async () => {
    await withShaderDOM(async (env) => {
      const { editor, hash } = createEditorWithShader()
      const calls: Array<{ hash: string; kind: string | null }> = []
      let supportsBitmap = true
      let transientlyInactive = true
      const sink: WorkerLiveImageSink = {
        get supportsBitmap() {
          return supportsBitmap
        },
        markBitmapUnsupported() {
          supportsBitmap = false
        },
        setLiveImage(imageHash, frame) {
          if (transientlyInactive && frame) {
            if (frame.kind === 'bitmap') frame.bitmap.close()
            return 'skipped'
          }
          calls.push({ hash: imageHash, kind: frame?.kind ?? null })
          return 'sent'
        }
      }

      let playback: ReturnType<typeof useShaderPlayback> | undefined
      const scope = effectScope()
      scope.run(() => {
        playback = useShaderPlayback({
          editor,
          getRenderer: () => null,
          getWorkerSink: () => sink,
          getView: () => editor.state,
          getViewport: () => ({ width: 200, height: 200 }),
          onPage: () => true,
          markDirty: noop,
          loadShaders: async () => ({
            createRendererFromJSON: () =>
              asDouble<ReturnType<typeof createRendererFromJSON>>({
                initialize: async () => undefined,
                renderFrame: async () => undefined,
                dispose: noop
              })
          })
        })
      })

      try {
        editor.startPlay()
        await nextTick()
        await sleep(5)

        // Skipped delivery must keep supportsBitmap true instead of downgrading to RGBA.
        await env.flushRaf(100)
        expect(supportsBitmap).toBe(true)
        expect(calls).toHaveLength(0)

        // Once active again, bitmap delivery succeeds.
        transientlyInactive = false
        await env.flushRaf(200)
        expect(supportsBitmap).toBe(true)
        expect(calls).toEqual([{ hash, kind: 'bitmap' }])

        // Within COPY_FRAME_MS, normal rAF tick is throttled; resetLiveFrames() forces immediate re-push.
        await env.flushRaf(205)
        expect(calls).toHaveLength(1)
        playback?.resetLiveFrames()
        await env.flushRaf(206)
        expect(calls).toHaveLength(2)
        expect(calls.at(-1)).toEqual({ hash, kind: 'bitmap' })
      } finally {
        scope.stop()
        editor.dispose()
      }
    })
  })
})
