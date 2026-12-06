import type { CanvasKit, Surface } from '@open-pencil/canvaskit'
import type { ColorProfile } from '@open-pencil/scene-graph'

import {
  configurePresentation,
  createWebGLContextParking,
  type WebGLContextParking
} from '#core/canvas/webgl'

type GrContext = NonNullable<ReturnType<CanvasKit['MakeGrContext']>>
type WebGLHandle = ReturnType<CanvasKit['GetWebGLContext']>

/** Parameters passed to a {@link WorkerSurfaceAllocator} when creating or resizing a surface. */
export interface WorkerSurfaceRequest {
  canvas: OffscreenCanvas | null
  width: number
  height: number
  documentColorSpace: ColorProfile
  wideGamutDisplay: boolean
}

/**
 * Result of allocating a worker Skia surface. `SkiaRenderer` assumes ownership of `surface`
 * (`dispose()` on destroy or `replaceSurface`); callers invoke `releaseContext()` after the
 * renderer releases the surface when no subsequent surface shares the same GPU context.
 */
export interface WorkerAllocatedSurface {
  readonly surface: Surface
  readonly glContext: WebGL2RenderingContext | null
  readonly presentation: ColorProfile
  readonly sameContext: boolean
  releaseContext(): void
}

/**
 * Injectable Skia surface allocator used inside {@link createCanvasWorkerRuntime}. Production runs
 * use WebGL2 on a transferred `OffscreenCanvas`; headless Bun tests inject a CPU `MakeSurface`
 * allocator without mocking `SkiaRenderer`.
 */
export interface WorkerSurfaceAllocator {
  create(ck: CanvasKit, request: WorkerSurfaceRequest): WorkerAllocatedSurface | null
  resize?(
    ck: CanvasKit,
    current: WorkerAllocatedSurface,
    request: WorkerSurfaceRequest
  ): WorkerAllocatedSurface | null
}

/** Options for {@link createWebGL2WorkerSurfaceAllocator}. */
export interface WebGL2WorkerSurfaceAllocatorOptions {
  /** Override 1×1 parking `OffscreenCanvas` creation for deterministic lifecycle tests. */
  createParkingCanvas?: () => OffscreenCanvas | null
}

interface SharedWebGLContext {
  readonly ck: CanvasKit
  readonly grContext: GrContext
  readonly handle: WebGLHandle
  readonly glContext: WebGL2RenderingContext
  readonly parking: WebGLContextParking
  released: boolean
}

function clampPixelExtent(value: number): number {
  return Math.max(1, Math.round(value))
}

function defaultCreateParkingCanvas(): OffscreenCanvas | null {
  return typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1)
}

function releaseSharedWebGLContext(shared: SharedWebGLContext): void {
  if (shared.released) return
  shared.released = true
  shared.grContext.delete()
  shared.parking.release(shared.ck, shared.handle, shared.glContext)
}

/**
 * Default browser worker surface allocator backed by a WebGL2 context on `OffscreenCanvas`.
 * Reuses the existing `GrDirectContext` across resizes so cached GPU tiles survive layout shifts,
 * and parks CanvasKit's current context on a 1×1 `OffscreenCanvas` upon context release.
 */
export function createWebGL2WorkerSurfaceAllocator(
  options: WebGL2WorkerSurfaceAllocatorOptions = {}
): WorkerSurfaceAllocator {
  const contexts = new WeakMap<WorkerAllocatedSurface, SharedWebGLContext>()
  const parking = createWebGLContextParking({
    createParkingCanvas: options.createParkingCanvas ?? defaultCreateParkingCanvas,
    contextAttributes: { majorVersion: 2 }
  })

  function wrap(
    surface: Surface,
    shared: SharedWebGLContext,
    presentation: ColorProfile,
    sameContext: boolean
  ): WorkerAllocatedSurface {
    const allocated: WorkerAllocatedSurface = {
      surface,
      glContext: shared.glContext,
      presentation,
      sameContext,
      releaseContext() {
        releaseSharedWebGLContext(shared)
      }
    }
    contexts.set(allocated, shared)
    return allocated
  }

  function surfaceColorSpace(ck: CanvasKit, presentation: ColorProfile) {
    return presentation === 'display-p3' ? ck.ColorSpace.DISPLAY_P3 : ck.ColorSpace.SRGB
  }

  return {
    create(ck, request) {
      const { canvas } = request
      if (!canvas) return null
      const width = clampPixelExtent(request.width)
      const height = clampPixelExtent(request.height)
      canvas.width = width
      canvas.height = height

      const handle = ck.GetWebGLContext(canvas, { majorVersion: 2 })
      if (!handle) return null

      let glContext: WebGL2RenderingContext | null = null
      let grContext: GrContext | null = null
      let surface: Surface | null = null
      let handedOff = false
      try {
        glContext = canvas.getContext('webgl2')
        if (!glContext) return null

        const presentation = configurePresentation(glContext, {
          documentColorSpace: request.documentColorSpace,
          wideGamutDisplay: request.wideGamutDisplay,
          width,
          height
        })
        if (!presentation) return null

        grContext = ck.MakeGrContext(handle)
        if (!grContext) return null

        surface = ck.MakeOnScreenGLSurface(
          grContext,
          width,
          height,
          surfaceColorSpace(ck, presentation)
        )
        if (!surface) return null

        const allocated = wrap(
          surface,
          { ck, grContext, handle, glContext, parking, released: false },
          presentation,
          false
        )
        handedOff = true
        return allocated
      } finally {
        if (!handedOff) {
          surface?.dispose()
          grContext?.delete()
          parking.release(ck, handle, glContext)
        }
      }
    },

    resize(ck, current, request) {
      const { canvas } = request
      const shared = contexts.get(current)
      if (!canvas || !shared || shared.released || shared.ck !== ck) return null

      const width = clampPixelExtent(request.width)
      const height = clampPixelExtent(request.height)
      canvas.width = width
      canvas.height = height

      const presentation = configurePresentation(shared.glContext, {
        documentColorSpace: request.documentColorSpace,
        wideGamutDisplay: request.wideGamutDisplay,
        width,
        height
      })
      if (!presentation) return null

      const surface = ck.MakeOnScreenGLSurface(
        shared.grContext,
        width,
        height,
        surfaceColorSpace(ck, presentation)
      )
      if (!surface) return null
      return wrap(surface, shared, presentation, true)
    }
  }
}
