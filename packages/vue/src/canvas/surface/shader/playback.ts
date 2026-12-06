import { usePreferredReducedMotion, useRafFn, watchThrottled } from '@vueuse/core'
import type { createRendererFromJSON } from 'shaders/core'
import { onScopeDispose, watch } from 'vue'

import {
  resolveEditorProfile,
  type Editor,
  type EditorProfileInputs,
  type EditorState
} from '@open-pencil/core'
import type { SkiaRenderer } from '@open-pencil/core/canvas'
import type { WorkerLiveImageDelivery, WorkerLiveImageFrame } from '@open-pencil/core/canvas/worker'
import { worldRectToScreen } from '@open-pencil/core/geometry'
import type { Rect, Size } from '@open-pencil/scene-graph/primitives'
import type { ShaderPreset } from '@open-pencil/scene-graph/shaders'
import { maxOf } from '@open-pencil/std/arrays'

import {
  advanceShaderClock,
  createShaderClock,
  holdShaderClock,
  type ShaderClock
} from '#vue/canvas/surface/shader/clock'
import { provideShaderFrames } from '#vue/canvas/surface/shader/frames'
import { presetKey, shadersOnPage } from '#vue/canvas/surface/shader/page'
import { canDrawShaders } from '#vue/canvas/surface/shader/rasterizer'

/** The longest side a playing shader is drawn at, however large it is on screen. */
const MAX_PLAY_EDGE = 1024
/**
 * How long a frame may spend drawing shaders and handing them to the canvas. A browser where
 * that is slow, such as Safari, which copies each WebGPU canvas into WebGL synchronously, draws
 * as many as fit and the rest on the next frames, in turn, rather than stalling every frame.
 */
const FRAME_BUDGET_MS = 8
/** The least time between frames where each frame is copied. */
const COPY_FRAME_MS = 1000 / 30
/** How often what is on screen is checked while the view moves. */
const VIEW_CHECK_MS = 200
/** How much a shader's size on screen may change before it is drawn at the new size. */
const RESIZE_FACTOR = 1.5

/** Target sink receiving live shader frames for a worker-backed canvas surface. */
export interface WorkerLiveImageSink {
  readonly supportsBitmap: boolean
  markBitmapUnsupported(): void
  setLiveImage(
    hash: string,
    frame: WorkerLiveImageFrame | null,
    nodeIds: Iterable<string>
  ): WorkerLiveImageDelivery
}

type ShadersModule = { createRendererFromJSON: typeof createRendererFromJSON }

/** A shader playing on its own WebGPU canvas, shown wherever its image is painted. */
interface Player {
  /** The preset it plays, as `presetKey` writes it. */
  preset: string
  nodeIds: Set<string>
  canvas: HTMLCanvasElement
  renderer: ReturnType<typeof createRendererFromJSON> | null
  /** Whether it is on screen, the only time it draws. */
  visible: boolean
  /** Whether a live frame was uploaded to the active renderer or worker and needs clearing. */
  hasLiveFrame: boolean
  disposed: boolean
  /** The copy of its last frame shown, where frames are copied, closed when the next replaces it. */
  copied: ImageBitmap | null
  clock: ShaderClock
}

function pixelRatio(): number {
  return window.devicePixelRatio || 1
}

/** Whether `size` is far enough from `fromWidth`, in pixels, to draw at again. */
function differs(fromWidth: number, size: Size): boolean {
  const factor = size.width / Math.max(1, fromWidth)
  return factor > RESIZE_FACTOR || factor < 1 / RESIZE_FACTOR
}

/** Whether a player drawing at `canvas`'s size should be drawn at `size` instead. */
function resized(canvas: HTMLCanvasElement, size: Size): boolean {
  return differs(canvas.width * pixelRatio(), size)
}

/**
 * Plays the shader paints on screen while the editor previews a page: each runs on a WebGPU
 * canvas at about its size on screen, and its frames replace the still frame wherever the canvas
 * paints that image, so the layers above, masks, and clipping draw as usual. A shader scrolled
 * out of view, or on a canvas scrolled off the page, pauses; leaving preview shows the still
 * frames again. Without WebGPU, or when the system asks for reduced motion, the still frames stay.
 */
export function useShaderPlayback(options: {
  editor: Editor
  getRenderer: () => SkiaRenderer | null
  /** Active worker-backed live-image sink when the scene canvas renders off the main thread. */
  getWorkerSink?: () => WorkerLiveImageSink | null
  /** The view this canvas draws: its pan, zoom, page, and whether it previews. */
  getView: () => Pick<EditorState, 'panX' | 'panY' | 'zoom' | 'currentPageId'> & EditorProfileInputs
  getViewport: () => Size
  /** Whether the canvas is on the page's screen; a canvas scrolled off the page plays nothing. */
  onPage: () => boolean
  markDirty: () => void
  /** Optional loader override for deterministic unit tests without WebGPU hardware. */
  loadShaders?: () => Promise<ShadersModule>
}) {
  const { editor, getRenderer, getWorkerSink, getView, getViewport, onPage, markDirty } = options
  const loadShaders = options.loadShaders ?? (() => import('shaders/core'))
  const frames = provideShaderFrames(editor)
  // Someone who asked their system for less motion sees each shader's still frame, as a browser
  // without WebGPU shows it.
  const hostWindow = globalThis.window
  const motion = usePreferredReducedMotion({ window: hostWindow })
  const players = new Map<string, Player>()
  /** Players starting at a new size beside the ones they replace, by image. */
  const replacing = new Map<string, Player>()
  /**
   * Sizes a replacement failed to start at, by image, with the preset it was for. The player it
   * would have replaced plays on, and no replacement is tried again near that size until the
   * preset changes or the view moves well away from it.
   */
  const failedSizes = new Map<string, { preset: string; size: Size }>()
  /** Shaders that failed to start, by the preset that failed, which are not tried again. */
  const failed = new Map<string, string>()
  /** Players to let go of once the frame being drawn is done with their renderers. */
  const retired: Player[] = []
  /** When the last frame was drawn, to space copied frames; 0 once playback pauses. */
  let lastFrameAt = 0
  let stepping = false
  /** Where the next frame starts drawing, when the last one ran out of time. */
  let turn = 0
  /** Whether this browser needs each frame copied before the canvas can show it. */
  let copyFrames = false
  /** Reused 2D canvas for synchronous RGBA pixel readback when `ImageBitmap` transfer is unavailable. */
  let rgbaScratch: HTMLCanvasElement | null = null

  function readCanvasRGBA(source: HTMLCanvasElement): WorkerLiveImageFrame | null {
    const { width, height } = source
    if (width <= 0 || height <= 0) return null
    try {
      const scratch = (rgbaScratch ??= document.createElement('canvas'))
      if (scratch.width !== width) scratch.width = width
      if (scratch.height !== height) scratch.height = height
      const context = scratch.getContext('2d')
      if (!context) return null
      context.clearRect(0, 0, width, height)
      context.drawImage(source, 0, 0)
      const { data } = context.getImageData(0, 0, width, height)
      return {
        kind: 'rgba',
        width,
        height,
        pixels: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        alphaType: 'unpremul'
      }
    } catch {
      return null
    }
  }

  function clearLiveFrame(hash: string, player: Player) {
    player.hasLiveFrame = false
    player.copied?.close()
    player.copied = null
    getRenderer()?.setLiveImage(hash, null, player.nodeIds)
    getWorkerSink?.()?.setLiveImage(hash, null, player.nodeIds)
  }

  function release() {
    for (const player of retired.splice(0)) {
      player.renderer?.dispose()
      player.copied?.close()
    }
  }

  /** Disposes `player`, at once or, while a frame draws, once that frame is done. */
  function retire(player: Player) {
    player.disposed = true
    retired.push(player)
    if (!stepping) release()
  }

  function stop(hash: string) {
    failedSizes.delete(hash)
    const replacement = replacing.get(hash)
    if (replacement) {
      replacement.disposed = true
      replacing.delete(hash)
    }
    const player = players.get(hash)
    if (!player) return
    players.delete(hash)
    clearLiveFrame(hash, player)
    // Islands drawing its frames and the canvas show the still frame again, however playback
    // ended: leaving preview, the shader leaving the page, or the system asking for less motion.
    frames.publish(hash, null)
    if (getRenderer()) markDirty()
    retire(player)
  }

  /** How many pixels a shader painted over `bounds` covers on screen, at most. */
  function screenSize(bounds: Rect[]): Size {
    const scale = getView().zoom * pixelRatio()
    const width = maxOf(bounds.map((rect) => rect.width)) * scale
    const height = maxOf(bounds.map((rect) => rect.height)) * scale
    const fit = Math.min(1, MAX_PLAY_EDGE / Math.max(width, height, 1))
    return {
      width: Math.max(1, Math.round(width * fit)),
      height: Math.max(1, Math.round(height * fit))
    }
  }

  function onScreen(bounds: Rect[]): boolean {
    const transform = getView()
    const view = getViewport()
    return bounds.some((bound) => {
      const rect = worldRectToScreen(transform, bound)
      return (
        rect.x < view.width &&
        rect.x + rect.width > 0 &&
        rect.y < view.height &&
        rect.y + rect.height > 0
      )
    })
  }

  /** Whether a replacement for `hash` failed at about `size`, for the preset it plays now. */
  function failedNear(hash: string, preset: string, size: Size): boolean {
    const failure = failedSizes.get(hash)
    if (!failure) return false
    if (failure.preset === preset && !differs(failure.size.width, size)) return true
    failedSizes.delete(hash)
    return false
  }

  /** Whether `player` should start again at `size`: its size on screen changed enough, untried. */
  function wantsNewSize(hash: string, player: Player, size: Size): boolean {
    return (
      !replacing.has(hash) && resized(player.canvas, size) && !failedNear(hash, player.preset, size)
    )
  }

  /**
   * Starts playing `hash`'s shader at `size`. A player that `replaces` one already playing, at
   * another size, starts beside it: the old one keeps drawing until the new one is ready, and the
   * new one takes over at the same point in the animation, so a zoom neither flashes the still
   * frame nor starts the animation over.
   */
  async function start(hash: string, preset: ShaderPreset, size: Size, replaces?: Player) {
    const canvas = document.createElement('canvas')
    // The renderer sizes its buffer at the device pixel ratio itself.
    canvas.width = Math.max(1, Math.round(size.width / pixelRatio()))
    canvas.height = Math.max(1, Math.round(size.height / pixelRatio()))
    const player: Player = {
      preset: presetKey(preset),
      nodeIds: new Set(),
      canvas,
      renderer: null,
      visible: true,
      hasLiveFrame: false,
      disposed: false,
      copied: null,
      clock: createShaderClock()
    }
    if (replaces) replacing.set(hash, player)
    else players.set(hash, player)
    // Read through a call: the player may be stopped while the library loads.
    const stopped = () => player.disposed
    let renderer: Player['renderer'] = null
    try {
      const shaders = await loadShaders()
      if (stopped()) return
      renderer = shaders.createRendererFromJSON(structuredClone(preset))
      await renderer.initialize(canvas)
    } catch (error) {
      // A shader that cannot play keeps its still frame until its preset changes. A newer
      // player that replaced this one while it started is left alone.
      console.warn('Could not play a shader', error)
      renderer?.dispose()
      // A replacement that fails leaves the player it would have replaced playing.
      if (replacing.get(hash) === player) {
        replacing.delete(hash)
        failedSizes.set(hash, { preset: player.preset, size })
      } else if (players.get(hash) === player) {
        stop(hash)
        failed.set(hash, player.preset)
      }
      return
    }
    if (stopped()) {
      renderer.dispose()
      return
    }
    player.renderer = renderer
    if (replacing.get(hash) !== player) return
    replacing.delete(hash)
    const previous = players.get(hash)
    // The one it replaces may have stopped meanwhile, as when preview ended; then so does this.
    if (!previous || previous !== replaces) {
      retire(player)
      return
    }
    player.nodeIds = previous.nodeIds
    player.visible = previous.visible
    player.hasLiveFrame = previous.hasLiveFrame
    // The old player kept drawing while this one started, so it takes over from there.
    player.clock = createShaderClock(previous.clock.elapsed)
    players.set(hash, player)
    // Its frame replaces the old one's at the next draw, so the canvas never shows the still.
    retire(previous)
  }

  /** Marks whether `player` is in view; leaving view holds its clock and frees its live texture. */
  function show(hash: string, player: Player, visible: boolean) {
    if (!visible) {
      holdShaderClock(player.clock)
      if (player.hasLiveFrame) {
        clearLiveFrame(hash, player)
        if (getRenderer()) markDirty()
      }
    }
    player.visible = visible
  }

  /** Starts, resizes, and stops players to match the shaders the view shows now. */
  function sync() {
    const view = getView()
    const playing =
      resolveEditorProfile(view).live !== null && canDrawShaders() && motion.value !== 'reduce'
    const wanted = playing ? shadersOnPage(editor, view.currentPageId) : new Map()
    const shown = onPage()
    for (const [hash, player] of players) {
      const shader = wanted.get(hash)
      if (!shader || presetKey(shader.preset) !== player.preset) stop(hash)
    }
    for (const [hash, shader] of wanted) {
      if (failed.get(hash) !== presetKey(shader.preset)) failed.delete(hash)
      const visible = shown && onScreen(shader.bounds)
      const size = screenSize(shader.bounds)
      const existing = players.get(hash)
      if (visible && existing && wantsNewSize(hash, existing, size)) {
        void start(hash, shader.preset, size, existing)
      }
      if (visible && !existing && !failed.has(hash)) void start(hash, shader.preset, size)
      // A new player is registered as it starts, so it is found here at once.
      const player = players.get(hash)
      if (!player) continue
      player.nodeIds = shader.nodeIds
      show(hash, player, visible)
    }
    // A frame with no shader on screen draws nothing, so the loop waits for one to come back.
    if ([...players.values()].some((player) => player.visible)) resume()
    else {
      pause()
      lastFrameAt = 0
    }
  }

  const { pause, resume } = useRafFn(
    ({ timestamp }) => {
      // Copied and cross-thread worker frames come at most every COPY_FRAME_MS, as each costs a copy.
      const throttled = copyFrames || (getRenderer() === null && getWorkerSink?.() != null)
      const tooSoon = throttled && lastFrameAt !== 0 && timestamp - lastFrameAt < COPY_FRAME_MS
      if (stepping || tooSoon) return
      lastFrameAt = timestamp
      stepping = true
      void step(timestamp).finally(() => {
        stepping = false
        release()
      })
    },
    { immediate: false, window: hostWindow }
  )

  function queueWorkerFrame(
    sink: WorkerLiveImageSink,
    hash: string,
    player: Player,
    workerCopies: Promise<{ hash: string; player: Player; frame: ImageBitmap | null }>[]
  ) {
    if (sink.supportsBitmap && typeof globalThis.createImageBitmap === 'function') {
      try {
        workerCopies.push(
          createImageBitmap(player.canvas).then(
            (frame) => ({ hash, player, frame }),
            () => {
              sink.markBitmapUnsupported()
              return { hash, player, frame: null }
            }
          )
        )
        return
      } catch {
        sink.markBitmapUnsupported()
      }
    }
    const rgba = readCanvasRGBA(player.canvas)
    if (rgba && sink.setLiveImage(hash, rgba, player.nodeIds) === 'sent') {
      player.hasLiveFrame = true
    }
  }

  async function flushLocalCopies(
    renderer: SkiaRenderer,
    copies: Promise<{ hash: string; player: Player; frame: ImageBitmap }>[],
    drewInitially: boolean
  ) {
    let drew = drewInitially
    for (const { hash, player, frame } of await Promise.all(copies)) {
      if (player.disposed || !player.visible) {
        frame.close()
        continue
      }
      renderer.setLiveImage(hash, frame, player.nodeIds)
      player.copied?.close()
      player.copied = frame
      player.hasLiveFrame = true
      drew = true
    }
    if (drew) markDirty()
  }

  async function flushWorkerCopies(
    workerCopies: Promise<{ hash: string; player: Player; frame: ImageBitmap | null }>[]
  ) {
    for (const { hash, player, frame } of await Promise.all(workerCopies)) {
      if (!frame) continue
      const currentSink = getWorkerSink?.() ?? null
      if (player.disposed || !player.visible || !currentSink) {
        frame.close()
        continue
      }
      const delivery = currentSink.setLiveImage(
        hash,
        { kind: 'bitmap', bitmap: frame },
        player.nodeIds
      )
      if (delivery === 'sent') {
        player.hasLiveFrame = true
      } else if (delivery === 'transfer-failed') {
        currentSink.markBitmapUnsupported()
      }
    }
  }

  function deliverLocalFrame(
    renderer: SkiaRenderer,
    hash: string,
    player: Player,
    copies: Promise<{ hash: string; player: Player; frame: ImageBitmap }>[]
  ): boolean {
    if (!copyFrames && uploads(renderer, hash, player)) {
      player.hasLiveFrame = true
      return true
    }
    copyFrames = true
    copies.push(createImageBitmap(player.canvas).then((frame) => ({ hash, player, frame })))
    return false
  }

  /**
   * Draws every visible shader and shows its frame. The WebGPU canvas itself is uploaded right
   * after drawing, in the same task, since it keeps its frame only until that task ends. A
   * browser that cannot upload a WebGPU canvas — or a worker-backed scene surface — gets a copied
   * `ImageBitmap` (falling back to RGBA bytes when `ImageBitmap` cannot be created or transferred),
   * spaced to at most every `COPY_FRAME_MS`.
   */
  async function step(now: number) {
    const renderer = getRenderer()
    const workerSink = renderer ? null : (getWorkerSink?.() ?? null)
    if (!renderer && !workerSink) return
    const copies: Promise<{ hash: string; player: Player; frame: ImageBitmap }>[] = []
    const workerCopies: Promise<{ hash: string; player: Player; frame: ImageBitmap | null }>[] = []
    let drew = false
    const drawing = [...players].filter(([, player]) => player.visible && player.renderer)
    const started = performance.now()
    for (let index = 0; index < drawing.length; index++) {
      const [hash, player] = drawing[(turn + index) % drawing.length]
      const deltaSeconds = advanceShaderClock(player.clock, now)
      await player.renderer?.renderFrame({ deltaSeconds, waitForGpu: false })
      if (player.disposed || !player.visible) continue
      // Preview's islands draw their shader layers from this frame, in this same task.
      frames.publish(hash, player.canvas)
      if (renderer) drew = deliverLocalFrame(renderer, hash, player, copies) || drew
      else if (workerSink) queueWorkerFrame(workerSink, hash, player, workerCopies)
      // The next frame starts with the shaders this one had no time for.
      if (performance.now() - started > FRAME_BUDGET_MS) {
        turn = (turn + index + 1) % drawing.length
        break
      }
    }
    if (renderer) await flushLocalCopies(renderer, copies, drew)
    if (workerCopies.length > 0) await flushWorkerCopies(workerCopies)
  }

  /** Whether the canvas shows `player`'s WebGPU canvas uploaded as it is. */
  function uploads(renderer: SkiaRenderer, hash: string, player: Player): boolean {
    try {
      return renderer.setLiveImage(hash, player.canvas, player.nodeIds)
    } catch {
      return false
    }
  }

  watch(
    () => [
      resolveEditorProfile(getView()).live !== null,
      getView().currentPageId,
      editor.state.sceneVersion,
      motion.value,
      onPage()
    ],
    sync,
    { immediate: true }
  )
  // The view moving or the canvas resizing, as it does when preview hides the panels, changes
  // what is on screen.
  watchThrottled(
    () => [
      getView().panX,
      getView().panY,
      getView().zoom,
      getViewport().width,
      getViewport().height
    ],
    sync,
    { throttle: VIEW_CHECK_MS }
  )

  /** Resets uploaded live-frame state so active shaders re-push on the next frame (e.g. after WebGL restore). */
  function resetLiveFrames() {
    for (const player of players.values()) player.hasLiveFrame = false
    lastFrameAt = 0
    if ([...players.values()].some((player) => player.visible)) resume()
  }

  onScopeDispose(() => {
    pause()
    for (const hash of Array.from(players.keys())) stop(hash)
    rgbaScratch = null
    release()
  })

  return { resetLiveFrames }
}
