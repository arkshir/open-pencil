import { describe, expect, test } from 'bun:test'

import { createDefaultEditorState } from '@open-pencil/core'
import { asDouble } from '@open-pencil/test-support/doubles'

import { isSameViewportTransform, resolveOverlayRenderState } from '#vue/canvas/surface/overlays'

describe('overlay drawnView alignment', () => {
  test('compares viewport transforms by exact panX, panY, and zoom', () => {
    expect(isSameViewportTransform(null, { panX: 0, panY: 0, zoom: 1 })).toBe(false)
    expect(
      isSameViewportTransform({ panX: 10, panY: -5, zoom: 2 }, { panX: 10, panY: -5, zoom: 2 })
    ).toBe(true)
    expect(
      isSameViewportTransform({ panX: 10, panY: -5, zoom: 2 }, { panX: 11, panY: -5, zoom: 2 })
    ).toBe(false)
  })

  test('aligns panX, panY, and zoom to drawnView during active pan/zoom navigation while preserving live selection chrome', () => {
    const drawn = { panX: 10, panY: 20, zoom: 1 }
    for (const phase of ['pan', 'zoom', 'momentum', 'settling'] as const) {
      const live = createDefaultEditorState('0:1')
      live.panX = 85
      live.panY = -40
      live.zoom = 1.75
      live.navigation = { phase, generation: 2, lastInputAt: 50 }
      live.selectedIds = new Set(['node-1'])

      const resolved = resolveOverlayRenderState(live, drawn, {
        dragType: phase === 'pan' ? 'pan' : null
      })
      expect(resolved).not.toBe(live)
      expect({ panX: resolved.panX, panY: resolved.panY, zoom: resolved.zoom }).toEqual(drawn)
      expect(resolved.selectedIds).toBe(live.selectedIds)
    }
  })

  test('returns live state directly when idle, when drawnView is null, or when drawnView already matches live', () => {
    const live = createDefaultEditorState('0:1')
    live.panX = 40
    live.panY = -12
    live.zoom = 1.5
    live.navigation = { phase: 'idle', generation: 1, lastInputAt: 10 }

    expect(resolveOverlayRenderState(live, { panX: 0, panY: 0, zoom: 1 })).toBe(live)

    live.navigation = { phase: 'pan', generation: 2, lastInputAt: 20 }
    expect(resolveOverlayRenderState(live, null)).toBe(live)
    expect(resolveOverlayRenderState(live, { panX: 40, panY: -12, zoom: 1.5 })).toBe(live)
  })

  test('keeps immediate main-thread live view during local pointer tools, drags, edits, and inline text editing', () => {
    const drawn = { panX: 0, panY: 0, zoom: 1 }
    const makeNavigating = () => {
      const state = createDefaultEditorState('0:1')
      state.panX = 120
      state.panY = 60
      state.zoom = 2
      state.navigation = { phase: 'pan', generation: 3, lastInputAt: 30 }
      return state
    }

    // Non-pan drags keep live feedback.
    expect(resolveOverlayRenderState(makeNavigating(), drawn, { dragType: 'draw' }).panX).toBe(120)
    expect(resolveOverlayRenderState(makeNavigating(), drawn, { dragType: 'move' }).panX).toBe(120)
    expect(resolveOverlayRenderState(makeNavigating(), drawn, { dragType: 'resize' }).panX).toBe(
      120
    )

    // Interactive edit lease keeps live feedback.
    expect(resolveOverlayRenderState(makeNavigating(), drawn, { interactive: true }).panX).toBe(120)

    // Marquee, pen, pencil, and inline text editing keep live feedback.
    const withMarquee = makeNavigating()
    withMarquee.marquee = { x: 0, y: 0, width: 50, height: 40 }
    expect(resolveOverlayRenderState(withMarquee, drawn)).toBe(withMarquee)

    const withPen = makeNavigating()
    withPen.penState = asDouble<NonNullable<typeof withPen.penState>>({ vertices: [] })
    expect(resolveOverlayRenderState(withPen, drawn)).toBe(withPen)

    const withPencil = makeNavigating()
    withPencil.pencilState = asDouble<NonNullable<typeof withPencil.pencilState>>({ points: [] })
    expect(resolveOverlayRenderState(withPencil, drawn)).toBe(withPencil)

    const withText = makeNavigating()
    withText.editingTextId = 'text-1'
    expect(resolveOverlayRenderState(withText, drawn)).toBe(withText)
  })
})
