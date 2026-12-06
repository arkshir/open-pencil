import { expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  createHeadlessWorkerSurfaceAllocator,
  createStructuredClonePortPair,
  readSurfaceRGBA
} from '#core-tests/helpers/canvas/worker-loopback'

import type { CanvasKit } from '@open-pencil/canvaskit'
import { sleep } from '@open-pencil/std/timing'
import { expectDefined } from '@open-pencil/test-support/assert'
import { FIXTURES } from '@open-pencil/test-support/paths'

import { SkiaRenderer } from '#core/canvas'
import {
  createCanvasWorkerHost,
  createCanvasWorkerRuntime,
  createWorkerSceneController,
  type CanvasWorkerEndpoint,
  type WorkerCommand,
  type WorkerFrameAck,
  type WorkerPlaceholders
} from '#core/canvas/worker'
import type { Editor } from '#core/editor'
import { fontManager, type FontManager } from '#core/text/font/manager'

/** Polling slice while awaiting asynchronous loopback frames in headless Bun tests. */
const LOOPBACK_POLL_MS = 5

/** Reads a font fixture from `tests/fixtures/fonts/` into an owned `ArrayBuffer`. */
export function loadFixtureFont(file: string): ArrayBuffer {
  const bytes = readFileSync(join(FIXTURES, 'fonts', file))
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

/** Polls until `predicate()` returns true or throws after ~1.5 s. */
export async function waitForLoopback(predicate: () => boolean, label: string): Promise<void> {
  for (let ticks = 0; ticks <= 300; ticks++) {
    if (predicate()) return
    await sleep(LOOPBACK_POLL_MS)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

/** Renders `editor`'s `'scene'` layer on a local headless CPU `SkiaRenderer` until settled. */
export async function renderLocalSceneRGBA(
  ck: CanvasKit,
  editor: Editor,
  width: number,
  height: number,
  options: { placeholders?: WorkerPlaceholders } = {}
): Promise<Uint8Array> {
  const surface = expectDefined(ck.MakeSurface(width, height), 'local surface')
  const renderer = new SkiaRenderer(ck, surface)
  if (options.placeholders) {
    renderer.stickyPlaceholder = options.placeholders.stickyPlaceholder
    renderer.connectorLabelPlaceholder = options.placeholders.connectorLabelPlaceholder
  }
  try {
    await renderer.loadFonts()
    renderer.syncFontGeneration()
    for (let attempt = 0; attempt < 20; attempt++) {
      renderer.renderFromEditorState(
        editor.state,
        editor.graph,
        null,
        width,
        height,
        false,
        'scene',
        false,
        1
      )
      if (renderer.tiledSceneCovered && !renderer.tiledScenePending) break
    }
    expect(renderer.tiledSceneCovered).toBe(true)
    return readSurfaceRGBA(ck, surface, width, height)
  } finally {
    renderer.destroy()
  }
}

function spyEndpoint(endpoint: CanvasWorkerEndpoint) {
  const sent: WorkerCommand[] = []
  const wrapped: CanvasWorkerEndpoint = {
    get onmessage() {
      return endpoint.onmessage
    },
    set onmessage(handler) {
      endpoint.onmessage = handler
    },
    get onmessageerror() {
      return endpoint.onmessageerror
    },
    set onmessageerror(handler) {
      endpoint.onmessageerror = handler
    },
    get onerror() {
      return endpoint.onerror
    },
    set onerror(handler) {
      endpoint.onerror = handler
    },
    postMessage(message: unknown, transfer?: Transferable[]) {
      const cmd = message as WorkerCommand
      // Capture file metadata before `structuredClone(..., { transfer })` detaches cloned copies.
      if (cmd.type === 'sync-fonts') {
        sent.push({
          type: 'sync-fonts',
          update: {
            ...cmd.update,
            files: cmd.update.files.map((file) => ({
              fileId: file.fileId,
              data: new ArrayBuffer(file.data.byteLength)
            }))
          }
        })
      } else {
        sent.push(cmd)
      }
      endpoint.postMessage(message, transfer)
    },
    start() {
      endpoint.start?.()
    },
    close() {
      endpoint.close?.()
    },
    terminate() {
      endpoint.terminate?.()
    }
  }
  return { wrapped, sent }
}

/** Mounts a full `structuredClone` worker loopback replicating from `sourceFonts` into `fontManager`. */
export async function mountFontLoopback(params: {
  ck: CanvasKit
  editor: Editor
  sourceFonts: FontManager
  width: number
  height: number
  placeholders?: WorkerPlaceholders
  documentId?: string
  surfaceId?: string
}) {
  const pair = createStructuredClonePortPair()
  const spy = spyEndpoint(pair.hostEndpoint)
  const surfaces = createHeadlessWorkerSurfaceAllocator()
  const acks: WorkerFrameAck[] = []
  const runtime = createCanvasWorkerRuntime(pair.workerEndpoint, {
    surfaceAllocator: surfaces.allocator,
    loadCanvasKit: () => Promise.resolve(params.ck),
    fonts: fontManager
  })
  const host = createCanvasWorkerHost({
    workerFactory: () => spy.wrapped,
    assets: { canvasKitURL: '/canvaskit.wasm', bundledFontURLs: {} },
    fonts: params.sourceFonts
  })
  const controller = createWorkerSceneController({
    host,
    editor: params.editor,
    documentId: params.documentId ?? 'doc-fonts',
    surfaceId: params.surfaceId ?? 'surface-fonts',
    fonts: params.sourceFonts,
    shouldShowRulers: () => false,
    ensureLocalRenderer: false,
    connectorLabelPlaceholder: params.placeholders?.connectorLabelPlaceholder ?? null,
    onFrameAck: (ack) => acks.push(ack)
  })

  await host.bootstrap()
  controller.syncInitialDocument()
  await controller.attach({
    canvas: null,
    width: params.width,
    height: params.height,
    dpr: 1,
    documentColorSpace: params.editor.graph.documentColorSpace,
    wideGamutDisplay: false,
    placeholders: params.placeholders
  })

  const waitSettled = async (label: string, minAcks = acks.length) => {
    await waitForLoopback(
      () =>
        acks.length >= minAcks &&
        controller.remoteRenderer.tiledSceneCovered &&
        !controller.remoteRenderer.tiledScenePending &&
        !controller.remoteRenderer.tiledScene.hasPendingWork(),
      label
    )
  }

  const readPixels = () =>
    readSurfaceRGBA(
      params.ck,
      expectDefined(surfaces.getLatestSurface(), 'worker surface'),
      params.width,
      params.height
    )

  const dispose = () => {
    controller.dispose()
    host.dispose()
    runtime.dispose()
  }

  return { host, controller, runtime, acks, sent: spy.sent, waitSettled, readPixels, dispose }
}

/** Temporarily replaces `globalThis.OffscreenCanvas` for headless Bun emoji tests. */
export async function withOffscreenCanvasStub<T>(stub: unknown, run: () => Promise<T>): Promise<T> {
  const previous: unknown = Reflect.get(globalThis, 'OffscreenCanvas')
  Reflect.set(globalThis, 'OffscreenCanvas', stub)
  try {
    return await run()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'OffscreenCanvas')
    else Reflect.set(globalThis, 'OffscreenCanvas', previous)
  }
}
