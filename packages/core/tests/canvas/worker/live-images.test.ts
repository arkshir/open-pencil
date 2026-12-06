import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair,
  makeTestPNG,
  readSurfaceRGBA
} from '#core-tests/helpers/canvas/worker-loopback'
import { noop } from 'es-toolkit'

import type { CanvasKit, Image, Surface } from '@open-pencil/canvaskit'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'
import { asDouble } from '@open-pencil/test-support/doubles'

import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  parseWorkerCommand,
  type CanvasWorkerEndpoint,
  type WorkerAllocatedSurface,
  type WorkerSurfaceAllocator
} from '#core/canvas/worker'
import { getCanvasKit } from '#core/canvaskit'
import { createEditor } from '#core/editor'

const ck = await getCanvasKit()

const WIDTH = 64
const HEIGHT = 64
const POLL_MS = 5

const restores: Array<() => void> = []
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore()
})

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let tick = 0; tick <= 200; tick++) {
    if (predicate()) return
    await sleep(POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

function solidRGBA(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a: number
): Uint8Array {
  const bytes = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < bytes.length; offset += 4) {
    bytes[offset] = r
    bytes[offset + 1] = g
    bytes[offset + 2] = b
    bytes[offset + 3] = a
  }
  return bytes
}

function pixelAt(rgba: Uint8Array, x: number, y: number) {
  const offset = (y * WIDTH + x) * 4
  return [rgba[offset], rgba[offset + 1], rgba[offset + 2], rgba[offset + 3]]
}

function trackMakeImage(base: CanvasKit) {
  let created = 0
  let deleted = 0
  const original = base.MakeImage.bind(base)
  const spy = spyOn(base, 'MakeImage').mockImplementation((info, bytes, bytesPerRow) => {
    const img = original(info, bytes, bytesPerRow)
    if (!img) return null
    created++
    let freed = false
    const origDelete = img.delete.bind(img)
    img.delete = () => {
      if (!freed) {
        freed = true
        deleted++
      }
      origDelete()
    }
    return img
  })
  restores.push(() => spy.mockRestore())
  return { counts: () => ({ created, deleted, live: created - deleted }) }
}

function createShaderSceneEditor() {
  const editor = createEditor()
  restores.push(() => editor.dispose())
  editor.state.pageColor = { r: 1, g: 1, b: 1, a: 1 }
  const pageId = editor.state.currentPageId
  editor.graph.images.set('shader-1', makeTestPNG(ck))
  const rect = editor.graph.createNode('RECTANGLE', pageId, {
    x: 8,
    y: 8,
    width: 48,
    height: 48,
    fills: [
      {
        type: 'IMAGE',
        imageHash: 'shader-1',
        imageScaleMode: 'FILL',
        color: { r: 0, g: 0, b: 0, a: 1 },
        opacity: 1,
        visible: true
      }
    ]
  })
  return { editor, nodeId: rect.id }
}

class FakeImageBitmap {
  closed = 0
  constructor(
    readonly width: number,
    readonly height: number,
    readonly rgba?: Uint8Array
  ) {}
  close() {
    this.closed++
  }
}

function installFakeImageBitmap() {
  const prev = globalThis.ImageBitmap
  Object.assign(globalThis, { ImageBitmap: FakeImageBitmap })
  restores.push(() => Object.assign(globalThis, { ImageBitmap: prev }))
}

/**
 * Paired endpoint that routes `FakeImageBitmap` instances directly (since headless Bun has no
 * native transferable `ImageBitmap`) while verifying `transfer` list ownership and cloning all
 * other payloads via `structuredClone`.
 */
function createBitmapCapablePortPair() {
  let stopped = false
  const transferred: Transferable[][] = []

  function deliver(target: CanvasWorkerEndpoint, data: unknown) {
    queueMicrotask(() => {
      if (stopped) return
      target.onmessage?.(new MessageEvent<unknown>('message', { data }))
    })
  }

  function clonePayload(message: unknown, transfer?: Transferable[]): unknown {
    if (transfer?.length) transferred.push([...transfer])
    const hasFakeBitmap = transfer?.some((item) => item instanceof FakeImageBitmap)
    if (hasFakeBitmap) return message
    return structuredClone(message, transfer?.length ? { transfer } : undefined)
  }

  const hostEndpoint: CanvasWorkerEndpoint = {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    postMessage(message, transfer) {
      if (stopped) return
      deliver(workerEndpoint, clonePayload(message, transfer))
    },
    start: noop,
    close: () => {
      stopped = true
    },
    terminate: () => {
      stopped = true
    }
  }
  const workerEndpoint: CanvasWorkerEndpoint = {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    postMessage(message, transfer) {
      if (stopped) return
      deliver(hostEndpoint, clonePayload(message, transfer))
    },
    start: noop,
    close: () => {
      stopped = true
    },
    terminate: () => {
      stopped = true
    }
  }
  return { hostEndpoint, workerEndpoint, transferred }
}

async function mountLiveImageController({
  id,
  hostEndpoint,
  workerEndpoint,
  surfaceAllocator,
  onFrameAck,
  onLiveImageFallback
}: {
  id: string
  hostEndpoint: CanvasWorkerEndpoint
  workerEndpoint: CanvasWorkerEndpoint
  surfaceAllocator: WorkerSurfaceAllocator
  onFrameAck?: () => void
  onLiveImageFallback?: (hash: string) => void
}) {
  const { editor, nodeId } = createShaderSceneEditor()
  const runtime = createCanvasWorkerRuntime(workerEndpoint, {
    surfaceAllocator,
    loadCanvasKit: () => Promise.resolve(ck)
  })
  const host = createCanvasWorkerHost({
    workerFactory: () => hostEndpoint,
    assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
  })
  const controller = createWorkerSceneController({
    host,
    editor,
    documentId: `doc-${id}`,
    surfaceId: `surface-${id}`,
    shouldShowRulers: () => false,
    ensureLocalRenderer: false,
    onFrameAck,
    onLiveImageFallback
  })
  restores.push(() => {
    controller.dispose()
    host.dispose()
    runtime.dispose()
  })
  await host.bootstrap()
  controller.syncInitialDocument()
  await controller.attach({
    canvas: null,
    width: WIDTH,
    height: HEIGHT,
    dpr: 1,
    documentColorSpace: 'srgb',
    wideGamutDisplay: false
  })
  return { editor, nodeId, controller }
}

describe('canvas worker live shader image streaming', () => {
  test('validates RGBA live image buffer byteLength in protocol schema', () => {
    expect(
      parseWorkerCommand({
        type: 'set-live-image',
        surfaceId: 's1',
        hash: 'h1',
        nodeIds: ['n1'],
        frame: { kind: 'rgba', width: 2, height: 2, pixels: new Uint8Array(16) }
      })?.type
    ).toBe('set-live-image')

    // Wrong byte length rejected.
    expect(
      parseWorkerCommand({
        type: 'set-live-image',
        surfaceId: 's1',
        hash: 'h1',
        nodeIds: ['n1'],
        frame: { kind: 'rgba', width: 2, height: 2, pixels: new Uint8Array(12) }
      })
    ).toBeNull()

    // Non-positive dimensions rejected.
    expect(
      parseWorkerCommand({
        type: 'set-live-image',
        surfaceId: 's1',
        hash: 'h1',
        nodeIds: ['n1'],
        frame: { kind: 'rgba', width: 0, height: 2, pixels: new Uint8Array(0) }
      })
    ).toBeNull()
  })

  test('streams RGBA live frames over structuredClone loopback without detaching caller buffers, restores still frame on null, and deletes SkImages cleanly', async () => {
    const pair = createStructuredClonePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const imageTracker = trackMakeImage(ck)
    let acks = 0
    const { nodeId, controller } = await mountLiveImageController({
      id: 'shader-rgba',
      hostEndpoint: pair.hostEndpoint,
      workerEndpoint: pair.workerEndpoint,
      surfaceAllocator: surfaces.allocator,
      onFrameAck: () => acks++
    })

    controller.sendFrame(WIDTH, HEIGHT, 1)
    await waitFor(() => acks >= 1, 'initial still frame')
    const stillPixels = readSurfaceRGBA(
      ck,
      expectDefined(surfaces.getLatestSurface(), 'still surface'),
      WIDTH,
      HEIGHT
    )
    const baselineImages = imageTracker.counts()

    // Upload magenta RGBA frame.
    const magenta = solidRGBA(4, 4, 240, 20, 200, 255)
    const beforeMagenta = acks
    expect(
      controller.setLiveImage(
        'shader-1',
        { kind: 'rgba', width: 4, height: 4, pixels: magenta, alphaType: 'unpremul' },
        [nodeId]
      )
    ).toBe('sent')
    // Caller buffer stays attached!
    expect(magenta.byteLength).toBe(64)
    await waitFor(() => acks > beforeMagenta, 'magenta live frame')
    const magentaDrawn = readSurfaceRGBA(
      ck,
      expectDefined(surfaces.getLatestSurface(), 'magenta surface'),
      WIDTH,
      HEIGHT
    )
    expect(pixelAt(magentaDrawn, 24, 24)).toEqual([240, 20, 200, 255])
    expect(imageTracker.counts().live - baselineImages.live).toBe(1)

    // Replace with cyan RGBA frame -> previous SkImage deleted immediately.
    const cyan = solidRGBA(4, 4, 15, 220, 235, 255)
    const beforeCyan = acks
    controller.setLiveImage(
      'shader-1',
      { kind: 'rgba', width: 4, height: 4, pixels: cyan, alphaType: 'unpremul' },
      [nodeId]
    )
    await waitFor(() => acks > beforeCyan, 'cyan live frame')
    const cyanDrawn = readSurfaceRGBA(
      ck,
      expectDefined(surfaces.getLatestSurface(), 'cyan surface'),
      WIDTH,
      HEIGHT
    )
    expect(pixelAt(cyanDrawn, 24, 24)).toEqual([15, 220, 235, 255])
    expect(imageTracker.counts().live - baselineImages.live).toBe(1)

    // Clear with null -> deletes live SkImage and restores stored PNG still frame.
    const beforeClear = acks
    controller.setLiveImage('shader-1', null, [])
    await waitFor(() => acks > beforeClear, 'cleared still frame')
    expect(imageTracker.counts().live - baselineImages.live).toBe(0)
    expect(
      readSurfaceRGBA(
        ck,
        expectDefined(surfaces.getLatestSurface(), 'restored surface'),
        WIDTH,
        HEIGHT
      )
    ).toEqual(stillPixels)

    // Re-upload then dispose surface -> live SkImage deleted on teardown.
    controller.setLiveImage(
      'shader-1',
      { kind: 'rgba', width: 4, height: 4, pixels: magenta, alphaType: 'unpremul' },
      [nodeId]
    )
    await waitFor(() => imageTracker.counts().live - baselineImages.live === 1, 're-uploaded live')
    controller.dispose()
    await waitFor(() => imageTracker.counts().live - baselineImages.live === 0, 'disposed live')
  })

  test('transfers ImageBitmap, reuses texture for matching dimensions, closes bitmaps, and falls back cleanly when unsupported', async () => {
    installFakeImageBitmap()
    const pair = createBitmapCapablePortPair()

    let textureCreated = 0
    let textureUpdated = 0
    let textureDeleted = 0
    let allowTextureUpload = true

    const baseSurfaceAllocator = createHeadlessWorkerSurfaceAllocator()
    const allocator: WorkerSurfaceAllocator = {
      create(canvasKit, request): WorkerAllocatedSurface | null {
        const allocated = baseSurfaceAllocator.allocator.create(canvasKit, request)
        if (!allocated) return null
        const realSurface = allocated.surface
        const fakeTextureImage = (width: number, height: number): Image => {
          const backing = expectDefined(
            canvasKit.MakeImage(
              {
                width,
                height,
                colorType: canvasKit.ColorType.RGBA_8888,
                alphaType: canvasKit.AlphaType.Unpremul,
                colorSpace: canvasKit.ColorSpace.SRGB
              },
              solidRGBA(width, height, 30, 180, 90, 255),
              width * 4
            ),
            'backing image'
          )
          textureCreated++
          const origDelete = backing.delete.bind(backing)
          backing.delete = () => {
            textureDeleted++
            origDelete()
          }
          return backing
        }
        const surface = new Proxy(realSurface, {
          get(target, prop, receiver) {
            if (prop === 'makeImageFromTextureSource') {
              return (src: { width: number; height: number }) =>
                allowTextureUpload ? fakeTextureImage(src.width, src.height) : null
            }
            if (prop === 'updateTextureFromSource') {
              return () => {
                if (!allowTextureUpload) throw new Error('upload unsupported')
                textureUpdated++
              }
            }
            const value: unknown = Reflect.get(target, prop, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          }
        }) as Surface
        return { ...allocated, surface }
      }
    }

    const fallbacks: string[] = []
    let acks = 0
    const { nodeId, controller } = await mountLiveImageController({
      id: 'shader-bmp',
      hostEndpoint: pair.hostEndpoint,
      workerEndpoint: pair.workerEndpoint,
      surfaceAllocator: allocator,
      onFrameAck: () => acks++,
      onLiveImageFallback: (hash) => fallbacks.push(hash)
    })
    controller.sendFrame(WIDTH, HEIGHT, 1)
    await waitFor(() => acks >= 1, 'initial bitmap test frame')

    // Frame 1: creates texture, transfers bitmap, and closes bitmap in worker.
    const bmp1 = new FakeImageBitmap(8, 8)
    expect(
      controller.setLiveImage('shader-1', { kind: 'bitmap', bitmap: asDouble<ImageBitmap>(bmp1) }, [
        nodeId
      ])
    ).toBe('sent')
    await waitFor(() => bmp1.closed === 1, 'bmp1 closed in worker')
    expect(pair.transferred.some((list) => list.includes(asDouble<Transferable>(bmp1)))).toBe(true)
    expect(textureCreated).toBe(1)
    expect(textureUpdated).toBe(0)

    // Frame 2: same dimensions reuse texture via updateTextureFromSource.
    const bmp2 = new FakeImageBitmap(8, 8)
    controller.setLiveImage('shader-1', { kind: 'bitmap', bitmap: asDouble<ImageBitmap>(bmp2) }, [
      nodeId
    ])
    await waitFor(() => bmp2.closed === 1, 'bmp2 closed in worker')
    expect(textureCreated).toBe(1)
    expect(textureUpdated).toBe(1)

    // Switch to RGBA fallback frame (same 8x8 size), then back to bitmap -> deletes raster image
    // instead of calling updateTextureFromSource on a non-texture image!
    controller.setLiveImage(
      'shader-1',
      { kind: 'rgba', width: 8, height: 8, pixels: solidRGBA(8, 8, 255, 0, 0, 255) },
      [nodeId]
    )
    await waitFor(() => textureDeleted === 1, 'old texture deleted when replaced by rgba')
    const bmp3 = new FakeImageBitmap(8, 8)
    controller.setLiveImage('shader-1', { kind: 'bitmap', bitmap: asDouble<ImageBitmap>(bmp3) }, [
      nodeId
    ])
    await waitFor(() => bmp3.closed === 1, 'bmp3 closed in worker')
    expect(textureCreated).toBe(2)
    expect(textureUpdated).toBe(1)

    // When texture upload fails and no OffscreenCanvas 2D exists, closes bitmap & emits fallback.
    allowTextureUpload = false
    const bmpFail = new FakeImageBitmap(16, 16)
    controller.setLiveImage(
      'shader-1',
      { kind: 'bitmap', bitmap: asDouble<ImageBitmap>(bmpFail) },
      [nodeId]
    )
    await waitFor(() => fallbacks.includes('shader-1'), 'live-image-fallback received')
    expect(bmpFail.closed).toBe(1)

    // When postMessage throws during transfer (e.g. DataCloneError), host closes bitmap and reports transfer-failed.
    const origPost = pair.hostEndpoint.postMessage
    pair.hostEndpoint.postMessage = () => {
      throw new DOMException('Cannot transfer WebGPU ImageBitmap', 'DataCloneError')
    }
    const bmpThrow = new FakeImageBitmap(8, 8)
    expect(
      controller.setLiveImage(
        'shader-1',
        { kind: 'bitmap', bitmap: asDouble<ImageBitmap>(bmpThrow) },
        [nodeId]
      )
    ).toBe('transfer-failed')
    expect(bmpThrow.closed).toBe(1)
    pair.hostEndpoint.postMessage = origPost

    // When the surface is transiently released, setLiveImage closes the bitmap and reports skipped.
    controller.release()
    const bmpReleased = new FakeImageBitmap(8, 8)
    expect(
      controller.setLiveImage(
        'shader-1',
        { kind: 'bitmap', bitmap: asDouble<ImageBitmap>(bmpReleased) },
        [nodeId]
      )
    ).toBe('skipped')
    expect(bmpReleased.closed).toBe(1)

    // Teardown releases any remaining live texture cleanly.
    controller.dispose()
    await waitFor(() => textureDeleted === textureCreated, 'all textures deleted on dispose')
  })

  test('decodes ImageBitmap via worker OffscreenCanvas 2D fallback when texture upload is unavailable', async () => {
    installFakeImageBitmap()
    const prevOffscreen = globalThis.OffscreenCanvas
    class FakeOffscreenCanvas2D {
      constructor(
        readonly width: number,
        readonly height: number
      ) {}
      private drawn: FakeImageBitmap | null = null
      getContext(kind: string) {
        if (kind !== '2d') return null
        return {
          drawImage: (bitmap: FakeImageBitmap) => {
            this.drawn = bitmap
          },
          getImageData: () => ({
            width: this.width,
            height: this.height,
            data: new Uint8ClampedArray(
              this.drawn?.rgba ?? solidRGBA(this.width, this.height, 40, 210, 120, 255)
            )
          })
        }
      }
    }
    Object.assign(globalThis, { OffscreenCanvas: FakeOffscreenCanvas2D })
    restores.push(() => Object.assign(globalThis, { OffscreenCanvas: prevOffscreen }))

    const pair = createBitmapCapablePortPair()
    const surfaces = createHeadlessWorkerSurfaceAllocator()
    const fallbacks: string[] = []
    let acks = 0
    const { nodeId, controller } = await mountLiveImageController({
      id: 'shader-2d',
      hostEndpoint: pair.hostEndpoint,
      workerEndpoint: pair.workerEndpoint,
      surfaceAllocator: surfaces.allocator,
      onFrameAck: () => acks++,
      onLiveImageFallback: (hash) => fallbacks.push(hash)
    })
    controller.sendFrame(WIDTH, HEIGHT, 1)
    await waitFor(() => acks >= 1, 'initial 2D fallback test frame')

    // CPU surface cannot makeImageFromTextureSource -> worker decodes via OffscreenCanvas 2D.
    const before = acks
    const bmp = new FakeImageBitmap(4, 4, solidRGBA(4, 4, 40, 210, 120, 255))
    controller.setLiveImage('shader-1', { kind: 'bitmap', bitmap: asDouble<ImageBitmap>(bmp) }, [
      nodeId
    ])
    await waitFor(() => acks > before, 'worker 2D fallback frame rendered')
    expect(bmp.closed).toBe(1)
    expect(fallbacks).toEqual([])
    expect(
      pixelAt(
        readSurfaceRGBA(
          ck,
          expectDefined(surfaces.getLatestSurface(), '2d surface'),
          WIDTH,
          HEIGHT
        ),
        24,
        24
      )
    ).toEqual([40, 210, 120, 255])
  })
})
