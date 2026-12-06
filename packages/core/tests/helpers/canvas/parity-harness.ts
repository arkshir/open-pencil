import { expect } from 'bun:test'

import type { CanvasKit } from '@open-pencil/canvaskit'
import type { Fill } from '@open-pencil/scene-graph'
import type { Color } from '@open-pencil/scene-graph/primitives'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'

import { SkiaRenderer, type ImagePreviewDecoder } from '#core/canvas'
import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  type CanvasWorkerEndpoint,
  type WorkerCommand,
  type WorkerFrameAck
} from '#core/canvas/worker'
import type { Editor } from '#core/editor'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair,
  readSurfaceRGBA
} from './worker-loopback'

/** Polling slice while awaiting asynchronous microtask/timer loopback frames in tests. */
const LOOPBACK_POLL_MS = 5
export const PARITY_WIDTH = 160
export const PARITY_HEIGHT = 120
export const PARITY_DPR = 1

export async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
  for (let ticks = 0; ticks <= 250; ticks++) {
    if (predicate()) return
    await sleep(LOOPBACK_POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

export async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

export function makeSolidPNG(ck: CanvasKit, color: Color, size = 8): Uint8Array {
  const surface = expectDefined(ck.MakeSurface(size, size), 'solid png surface')
  try {
    surface.getCanvas().clear(ck.Color4f(color.r, color.g, color.b, color.a))
    surface.flush()
    const snapshot = surface.makeImageSnapshot()
    try {
      return expectDefined(snapshot.encodeToBytes(), 'encoded solid png').slice()
    } finally {
      snapshot.delete()
    }
  } finally {
    surface.dispose()
  }
}

export function imageFill(imageHash: string): Fill {
  return {
    type: 'IMAGE',
    imageHash,
    imageScaleMode: 'FILL',
    color: { r: 0, g: 0, b: 0, a: 1 },
    opacity: 1,
    visible: true
  }
}

async function renderLocalPixels(
  ck: CanvasKit,
  editor: Editor,
  width: number,
  height: number,
  dpr: number
): Promise<Uint8Array> {
  const pixelWidth = Math.round(width * dpr)
  const pixelHeight = Math.round(height * dpr)
  const surface = expectDefined(ck.MakeSurface(pixelWidth, pixelHeight), 'local surface')
  const renderer = new SkiaRenderer(ck, surface)
  try {
    await renderer.loadFonts()
    const interactive = editor.isInteractiveEditing()
    for (let attempt = 0; attempt < 25; attempt++) {
      renderer.renderFromEditorState(
        editor.state,
        editor.graph,
        null,
        width,
        height,
        false,
        'scene',
        interactive,
        dpr
      )
      if (renderer.tiledSceneCovered && !renderer.tiledScenePending) break
    }
    expect(renderer.tiledSceneCovered).toBe(true)
    return readSurfaceRGBA(ck, surface, pixelWidth, pixelHeight)
  } finally {
    renderer.destroy()
  }
}

interface RecordedCommand {
  command: WorkerCommand
  transferCount: number
}

export async function openParityHarness(
  ck: CanvasKit,
  editor: Editor,
  options: {
    width?: number
    height?: number
    dpr?: number
    createImagePreviewDecoder?: () => ImagePreviewDecoder | null
  } = {}
) {
  const width = options.width ?? PARITY_WIDTH
  const height = options.height ?? PARITY_HEIGHT
  const dpr = options.dpr ?? PARITY_DPR
  const pair = createStructuredClonePortPair()
  const surfaces = createHeadlessWorkerSurfaceAllocator()
  const recorded: RecordedCommand[] = []
  const acks: WorkerFrameAck[] = []

  const spyHostEndpoint: CanvasWorkerEndpoint = {
    get onmessage() {
      return pair.hostEndpoint.onmessage
    },
    set onmessage(handler) {
      pair.hostEndpoint.onmessage = handler
    },
    get onmessageerror() {
      return pair.hostEndpoint.onmessageerror
    },
    set onmessageerror(handler) {
      pair.hostEndpoint.onmessageerror = handler
    },
    get onerror() {
      return pair.hostEndpoint.onerror
    },
    set onerror(handler) {
      pair.hostEndpoint.onerror = handler
    },
    postMessage(message: unknown, transfer?: Transferable[]) {
      const command = message as WorkerCommand
      recorded.push({
        command: structuredClone(command),
        transferCount: transfer?.length ?? 0
      })
      pair.hostEndpoint.postMessage(message, transfer)
    },
    start() {
      pair.hostEndpoint.start?.()
    },
    close() {
      pair.hostEndpoint.close?.()
    },
    terminate() {
      pair.hostEndpoint.terminate?.()
    }
  }

  const runtimeOptions = {
    surfaceAllocator: surfaces.allocator,
    loadCanvasKit: () => Promise.resolve(ck),
    createImagePreviewDecoder: options.createImagePreviewDecoder
  }
  const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, runtimeOptions)
  const host = createCanvasWorkerHost({
    workerFactory: () => spyHostEndpoint,
    assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} }
  })
  const controller = createWorkerSceneController({
    host,
    editor,
    documentId: 'doc-parity',
    surfaceId: 'surface-parity',
    shouldShowRulers: () => false,
    ensureLocalRenderer: false,
    onFrameAck: (ack) => acks.push(ack)
  })

  await host.bootstrap()
  controller.syncInitialDocument()
  await controller.attach({
    canvas: null,
    width: Math.round(width * dpr),
    height: Math.round(height * dpr),
    dpr,
    documentColorSpace: editor.graph.documentColorSpace,
    wideGamutDisplay: false
  })

  async function settleAndAssertParity(label: string): Promise<Uint8Array> {
    const interactive = editor.isInteractiveEditing()
    controller.sendFrame(width, height, dpr)
    const targetRev = controller.remoteRenderer.latestSentRevision
    const targetSeq = controller.remoteRenderer.latestSentFrameSequence
    await waitForCondition(
      () =>
        controller.remoteRenderer.ackedRevision >= targetRev &&
        controller.remoteRenderer.ackedFrameSequence >= targetSeq &&
        controller.remoteRenderer.tiledSceneCovered &&
        !controller.remoteRenderer.tiledScenePending &&
        (interactive || !controller.remoteRenderer.tiledScene.hasPendingWork()),
      label
    )
    const workerPixels = readSurfaceRGBA(
      ck,
      expectDefined(surfaces.getLatestSurface(), `${label} worker surface`),
      Math.round(width * dpr),
      Math.round(height * dpr)
    )
    const localPixels = await renderLocalPixels(ck, editor, width, height, dpr)
    expect(workerPixels).toEqual(localPixels)
    return workerPixels
  }

  return {
    controller,
    host,
    runtime,
    surfaces,
    recorded,
    acks,
    settleAndAssertParity,
    commandsOfType<T extends WorkerCommand['type']>(type: T) {
      return recorded.filter(
        (entry): entry is { command: Extract<WorkerCommand, { type: T }>; transferCount: number } =>
          entry.command.type === type
      )
    },
    dispose() {
      controller.dispose()
      host.dispose()
      runtime.dispose()
    }
  }
}
