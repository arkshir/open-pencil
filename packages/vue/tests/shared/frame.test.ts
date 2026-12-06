import { afterEach, describe, expect, test } from 'bun:test'

import { nextTick, shallowRef } from 'vue'

import { createAnimationFrameQueue } from '@open-pencil/test-support/frame'

import { nextFrame, nextShownFrame } from '#vue/shared/frame'

const saved = {
  request: Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame'),
  cancel: Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame')
}

/**
 * A page whose animation frames arrive only when the test draws one, and which the test can
 * hide, as a browser hides a background tab.
 */
function page(initial: DocumentVisibilityState) {
  const frames = createAnimationFrameQueue()
  globalThis.requestAnimationFrame = frames.requestAnimationFrame
  globalThis.cancelAnimationFrame = frames.cancelAnimationFrame
  return {
    visibility: shallowRef<DocumentVisibilityState>(initial),
    pending: frames.pending,
    draw: () => frames.draw()
  }
}

/** Whether a promise has resolved once the callbacks already queued have run. */
async function settled(promise: Promise<void>): Promise<boolean> {
  let done = false
  void promise.finally(() => {
    done = true
  })
  await nextTick()
  await Promise.resolve()
  return done
}

afterEach(() => {
  if (saved.request) Object.defineProperty(globalThis, 'requestAnimationFrame', saved.request)
  else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
  if (saved.cancel) Object.defineProperty(globalThis, 'cancelAnimationFrame', saved.cancel)
  else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
})

describe('waiting for the next frame', () => {
  test('resolves on the next frame in a tab on screen', async () => {
    const shown = page('visible')
    const frame = nextFrame({ visibility: shown.visibility })
    expect(await settled(frame)).toBe(false)
    shown.draw()
    expect(await settled(frame)).toBe(true)
  })

  // A hidden tab draws no frames; an open started there must not wait for the tab to be shown.
  test('resolves at once in a hidden tab', async () => {
    const hidden = page('hidden')
    expect(await settled(nextFrame({ visibility: hidden.visibility }))).toBe(true)
    expect(hidden.pending.size).toBe(0)
  })

  test('stops waiting when the tab is hidden, and drops the frame it asked for', async () => {
    const shown = page('visible')
    const frame = nextFrame({ visibility: shown.visibility })
    expect(await settled(frame)).toBe(false)
    shown.visibility.value = 'hidden'
    expect(await settled(frame)).toBe(true)
    expect(shown.pending.size).toBe(0)
  })

  test('resolves at once when requestAnimationFrame is unavailable', async () => {
    const shown = page('visible')
    // Headless runtimes have no animation frame loop to wait for.
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
    expect(await settled(nextFrame({ visibility: shown.visibility }))).toBe(true)
    await expect(nextShownFrame({ visibility: shown.visibility })).resolves.toBeUndefined()
  })

  // Placing the view needs the canvas's size, which a hidden tab never reports.
  test('a shown frame waits for the tab to be shown, then for its frame', async () => {
    const hidden = page('hidden')
    const frame = nextShownFrame({ visibility: hidden.visibility })
    expect(await settled(frame)).toBe(false)
    expect(hidden.pending.size).toBe(0)
    hidden.visibility.value = 'visible'
    expect(await settled(frame)).toBe(false)
    hidden.draw()
    expect(await settled(frame)).toBe(true)
  })

  test('a shown frame waits again when the tab is hidden before its frame', async () => {
    const shown = page('visible')
    const frame = nextShownFrame({ visibility: shown.visibility })
    expect(await settled(frame)).toBe(false)
    shown.visibility.value = 'hidden'
    expect(await settled(frame)).toBe(false)
    expect(shown.pending.size).toBe(0)
    shown.visibility.value = 'visible'
    expect(await settled(frame)).toBe(false)
    shown.draw()
    expect(await settled(frame)).toBe(true)
  })

  test('a shown frame stops waiting when its work is cancelled', async () => {
    const hidden = page('hidden')
    const abort = new AbortController()
    let reason: unknown = null
    const frame = nextShownFrame({ visibility: hidden.visibility, signal: abort.signal }).catch(
      (error: unknown) => {
        reason = error
      }
    )
    abort.abort(new Error('superseded'))
    await frame
    expect(reason).toHaveProperty('message', 'superseded')
    hidden.visibility.value = 'visible'
    await nextTick()
    expect(hidden.pending.size).toBe(0)
  })

  test('resolves when the frame comes back at once, as a test double may run it', async () => {
    const shown = page('visible')
    globalThis.requestAnimationFrame = (callback) => {
      callback(0)
      return 1
    }
    globalThis.cancelAnimationFrame = () => undefined
    expect(await settled(nextFrame({ visibility: shown.visibility }))).toBe(true)
  })
})
