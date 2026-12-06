import { describe, expect, test } from 'bun:test'

import { noop } from 'es-toolkit'

import type { CanvasKit, Surface } from '@open-pencil/canvaskit'
import type { ColorProfile } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'
import { asDouble } from '@open-pencil/test-support/doubles'

import { bitmapDimensions, configurePresentation, isHardwareRenderer } from '#core/canvas'
import { createWebGL2WorkerSurfaceAllocator } from '#core/canvas/worker'
import { resizeWorkerSurface } from '#core/canvas/worker/presentation'

const RGBA8 = 32856
const RGBA16F = 34842

interface FakeGLOptions {
  colorSpace?: ColorProfile
  format?: number
  acceptFloatStorage?: boolean
  ignoreColorSpaceSetter?: boolean
  extensions?: string[]
}

function createFakeGLCanvas(options: FakeGLOptions = {}) {
  const extensions = new Set(options.extensions ?? ['EXT_color_buffer_float', 'EXT_float_blend'])
  const storageCalls: Array<{ format: number; width: number; height: number }> = []
  let activeColorSpace: ColorProfile = options.colorSpace ?? 'srgb'
  const gl = {
    RGBA8,
    RGBA16F,
    drawingBufferFormat: options.format ?? RGBA8,
    drawingBufferWidth: 1,
    drawingBufferHeight: 1,
    get drawingBufferColorSpace(): ColorProfile {
      return activeColorSpace
    },
    set drawingBufferColorSpace(value: ColorProfile) {
      if (!options.ignoreColorSpaceSetter) activeColorSpace = value
    },
    getExtension(name: string) {
      return extensions.has(name) ? { loseContext: () => undefined } : null
    },
    drawingBufferStorage(format: number, width: number, height: number) {
      storageCalls.push({ format, width, height })
      const accepted = format !== RGBA16F || options.acceptFloatStorage !== false
      if (accepted) {
        gl.drawingBufferFormat = format
        gl.drawingBufferWidth = width
        gl.drawingBufferHeight = height
      }
    }
  }

  const canvas = {
    width: 1,
    height: 1,
    getContext(kind: string) {
      return kind === 'webgl2' ? gl : null
    }
  }

  return {
    canvas: asDouble<OffscreenCanvas>(canvas),
    rawCanvas: canvas,
    gl,
    storageCalls
  }
}

function createFakeCanvasKit(options: { failResizeSurface?: boolean } = {}) {
  const SRGB = { tag: 'srgb' }
  const DISPLAY_P3 = { tag: 'display-p3' }
  const surfaceCalls: Array<{ width: number; height: number; colorSpace: unknown }> = []
  const deletedContexts: number[] = []
  let nextHandle = 1
  let grContextDeletes = 0
  let grContextCreates = 0

  const ck = {
    ColorSpace: { SRGB, DISPLAY_P3 },
    GetWebGLContext() {
      return nextHandle++
    },
    deleteContext(handle: number) {
      deletedContexts.push(handle)
    },
    MakeGrContext() {
      grContextCreates++
      return {
        delete() {
          grContextDeletes++
        }
      }
    },
    MakeOnScreenGLSurface(_gr: unknown, width: number, height: number, colorSpace: unknown) {
      surfaceCalls.push({ width, height, colorSpace })
      if (options.failResizeSurface && surfaceCalls.length > 1) return null
      return asDouble<Surface>({ width: () => width, height: () => height, dispose: noop })
    }
  }

  return {
    ck: asDouble<CanvasKit>(ck),
    SRGB,
    DISPLAY_P3,
    surfaceCalls,
    deletedContexts,
    counts: () => ({ grContextCreates, grContextDeletes })
  }
}

describe('worker color-space presentation and WebGL2 allocator', () => {
  test('computes clamped rounded bitmap dimensions from CSS size and dpr', () => {
    expect(bitmapDimensions(200, 100, 2)).toEqual({ width: 400, height: 200 })
    expect(bitmapDimensions(333, 201, 1.5)).toEqual({ width: 500, height: 302 })
    expect(bitmapDimensions(0.1, 0.1, 0.5)).toEqual({ width: 1, height: 1 })
  })

  test('exports pure presentation helpers shared by main-thread and worker surfaces', () => {
    const { gl } = createFakeGLCanvas()
    expect(
      configurePresentation(gl, {
        documentColorSpace: 'display-p3',
        wideGamutDisplay: true,
        width: 320,
        height: 200
      })
    ).toBe('display-p3')
    expect(isHardwareRenderer('ANGLE (Apple, Apple M4)')).toBe(true)
    expect(isHardwareRenderer('Google SwiftShader')).toBe(false)
  })

  test('allocates Display P3 float surface on wide-gamut display and transitions back to sRGB reusing GrContext', () => {
    const allocator = createWebGL2WorkerSurfaceAllocator()
    const { ck, SRGB, DISPLAY_P3, surfaceCalls, deletedContexts, counts } = createFakeCanvasKit()
    const { canvas, rawCanvas, gl, storageCalls } = createFakeGLCanvas()

    const first = allocator.create(ck, {
      canvas,
      width: 320,
      height: 180,
      documentColorSpace: 'display-p3',
      wideGamutDisplay: true
    })
    const allocatedFirst = expectDefined(first, 'first allocated surface')
    expect(allocatedFirst.presentation).toBe('display-p3')
    expect(allocatedFirst.sameContext).toBe(false)
    expect(rawCanvas.width).toBe(320)
    expect(rawCanvas.height).toBe(180)
    expect(gl.drawingBufferFormat).toBe(RGBA16F)
    expect(gl.drawingBufferColorSpace).toBe('display-p3')
    expect(surfaceCalls[0]).toEqual({ width: 320, height: 180, colorSpace: DISPLAY_P3 })

    // Resize and switch document back to sRGB on the same WebGL2 GrDirectContext.
    const resized = allocator.resize?.(ck, allocatedFirst, {
      canvas,
      width: 500,
      height: 300,
      documentColorSpace: 'srgb',
      wideGamutDisplay: true
    })
    expect(resized).not.toBeNull()
    expect(resized?.presentation).toBe('srgb')
    expect(resized?.sameContext).toBe(true)
    expect(rawCanvas.width).toBe(500)
    expect(rawCanvas.height).toBe(300)
    expect(gl.drawingBufferFormat).toBe(RGBA8)
    expect(gl.drawingBufferColorSpace).toBe('srgb')
    expect(surfaceCalls[1]).toEqual({ width: 500, height: 300, colorSpace: SRGB })
    expect(storageCalls).toEqual([
      { format: RGBA16F, width: 320, height: 180 },
      { format: RGBA8, width: 500, height: 300 }
    ])
    expect(counts().grContextCreates).toBe(1)

    resized?.releaseContext()
    expect(counts().grContextDeletes).toBe(1)
    expect(deletedContexts).toEqual([1])
  })

  test('falls back to sRGB when wideGamutDisplay is false or float extensions are absent', () => {
    const allocator = createWebGL2WorkerSurfaceAllocator()
    const { ck, SRGB, surfaceCalls } = createFakeCanvasKit()

    const nonWide = createFakeGLCanvas()
    const srgbByDisplay = allocator.create(ck, {
      canvas: nonWide.canvas,
      width: 100,
      height: 100,
      documentColorSpace: 'display-p3',
      wideGamutDisplay: false
    })
    expect(srgbByDisplay?.presentation).toBe('srgb')
    expect(surfaceCalls[0]?.colorSpace).toBe(SRGB)
    expect(nonWide.storageCalls).toEqual([])
    srgbByDisplay?.releaseContext()

    const noFloat = createFakeGLCanvas({ extensions: [] })
    const srgbByExt = allocator.create(ck, {
      canvas: noFloat.canvas,
      width: 100,
      height: 100,
      documentColorSpace: 'display-p3',
      wideGamutDisplay: true
    })
    expect(srgbByExt?.presentation).toBe('srgb')
    expect(surfaceCalls[1]?.colorSpace).toBe(SRGB)
    srgbByExt?.releaseContext()
  })

  test('cleans up registered WebGL context when configurePresentation returns null', () => {
    const allocator = createWebGL2WorkerSurfaceAllocator()
    const { ck, deletedContexts, counts } = createFakeCanvasKit()
    const broken = createFakeGLCanvas({ colorSpace: 'display-p3', ignoreColorSpaceSetter: true })

    const allocated = allocator.create(ck, {
      canvas: broken.canvas,
      width: 120,
      height: 90,
      documentColorSpace: 'srgb',
      wideGamutDisplay: true
    })
    expect(allocated).toBeNull()
    expect(deletedContexts).toEqual([1])
    expect(counts().grContextCreates).toBe(0)
  })

  test('releases WebGL handle and GrContext when MakeGrContext or MakeOnScreenGLSurface throws', () => {
    const allocator = createWebGL2WorkerSurfaceAllocator()
    const { ck, deletedContexts, counts } = createFakeCanvasKit()
    const glCanvas = createFakeGLCanvas()

    const origMakeGr = ck.MakeGrContext
    ck.MakeGrContext = () => {
      throw new Error('MakeGrContext boom')
    }
    expect(() =>
      allocator.create(ck, {
        canvas: glCanvas.canvas,
        width: 120,
        height: 90,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
    ).toThrow('MakeGrContext boom')
    expect(deletedContexts).toEqual([1])
    expect(counts().grContextDeletes).toBe(0)

    ck.MakeGrContext = origMakeGr
    ck.MakeOnScreenGLSurface = () => {
      throw new Error('MakeOnScreenGLSurface boom')
    }
    expect(() =>
      allocator.create(ck, {
        canvas: glCanvas.canvas,
        width: 120,
        height: 90,
        documentColorSpace: 'srgb',
        wideGamutDisplay: false
      })
    ).toThrow('MakeOnScreenGLSurface boom')
    expect(deletedContexts).toEqual([1, 2])
    expect(counts().grContextDeletes).toBe(1)
  })

  test('disposes replacement surface and new context when replaceSurface throws during resize', () => {
    const { ck } = createFakeCanvasKit()
    for (const sameContext of [false, true]) {
      let nextDisposed = 0
      let nextContextReleased = 0
      let prevContextReleased = 0
      const previous = {
        surface: asDouble<Surface>({ dispose: noop }),
        glContext: null,
        presentation: 'srgb' as const,
        sameContext: false,
        releaseContext() {
          prevContextReleased++
        }
      }
      const next = {
        surface: asDouble<Surface>({
          dispose() {
            nextDisposed++
          }
        }),
        glContext: null,
        presentation: 'display-p3' as const,
        sameContext,
        releaseContext() {
          nextContextReleased++
        }
      }
      const renderer = {
        presentationColorSpace: 'srgb' as ColorProfile,
        replaceSurface() {
          throw new Error('replaceSurface boom')
        }
      }
      const record = {
        surfaceId: 'surface-throw',
        canvas: null,
        allocated: previous,
        renderer:
          asDouble<NonNullable<Parameters<typeof resizeWorkerSurface>[2]['renderer']>>(renderer),
        latestRender: null,
        lastAck: null,
        width: 100,
        height: 80,
        dpr: 1,
        documentColorSpace: 'srgb' as ColorProfile,
        wideGamutDisplay: true,
        dirty: false,
        disposed: false
      }
      expect(() =>
        resizeWorkerSurface(
          ck,
          { create: () => next, resize: () => (sameContext ? next : null) },
          record,
          { width: 200, height: 120, dpr: 1 },
          noop
        )
      ).toThrow('replaceSurface boom')
      expect(nextDisposed).toBe(1)
      expect(nextContextReleased).toBe(sameContext ? 0 : 1)
      expect(prevContextReleased).toBe(0)
      expect(record.allocated).toBe(previous)
      expect(renderer.presentationColorSpace).toBe('srgb')
    }
  })
})
