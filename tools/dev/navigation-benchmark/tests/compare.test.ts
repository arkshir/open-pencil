import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { compareNavigationMetrics, readAdjacentRenderThread } from '../src/compare'
import type { NavigationMetrics } from '../src/types'

function metrics(displayP95: number, crispMs: number): NavigationMetrics {
  const distribution = { count: 1, min: 1, median: 1, p95: displayP95, p99: 1, max: 1, mean: 1 }
  return {
    durationMs: 1,
    eventCount: 1,
    viewportUpdateCount: 1,
    renderCount: 1,
    displayFrameIntervalsMs: distribution,
    renderFrameIntervalsMs: distribution,
    renderDurationsMs: distribution,
    eventToViewportMs: distribution,
    eventToRenderEndMs: distribution,
    zoomAnchorDriftPx: distribution,
    maximumJumpPx: 1,
    finalInputToCrispMs: crispMs,
    scheduler: {
      frameCount: 0,
      maximumJobsPerFrame: 0,
      maximumJobRenderMs: 0,
      overBudgetJobs: 0,
      maximumDeadlineOverrunMs: 0,
      cancelledJobs: 0
    },
    longTasks: { count: 0, totalMs: 0, maximumMs: 0 },
    missedDisplayFrames: { over8Ms: 0, over16Ms: 0, over33Ms: 0, over50Ms: 0 },
    renderGaps: { over8Ms: 0, over16Ms: 0, over33Ms: 0, over50Ms: 0 }
  }
}

describe('navigation benchmark comparison', () => {
  test('reports absolute and relative candidate regressions', () => {
    const comparison = compareNavigationMetrics(metrics(10, 40), metrics(15, 60))
    expect(comparison.displayFrameP95Ms).toEqual({
      baseline: 10,
      candidate: 15,
      delta: 5,
      ratio: 1.5
    })
    expect(comparison.finalInputToCrispMs.ratio).toBe(1.5)
    expect(comparison.baselineRenderThread).toBeNull()
    expect(comparison.candidateRenderThread).toBeNull()
    expect(comparison.renderThreadMismatch).toBe(false)
  })

  test('records renderThread metadata from adjacent environment.json and flags mixed-mode comparisons', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nav-bench-compare-'))
    try {
      const baseDir = join(dir, 'base')
      const candDir = join(dir, 'cand')
      const missingDir = join(dir, 'missing')
      await Promise.all([
        Bun.write(join(baseDir, 'metrics.json'), JSON.stringify(metrics(10, 40))),
        Bun.write(join(baseDir, 'environment.json'), JSON.stringify({ renderThread: 'main' })),
        Bun.write(join(candDir, 'metrics.json'), JSON.stringify(metrics(8, 30))),
        Bun.write(join(candDir, 'environment.json'), JSON.stringify({ renderThread: 'worker' })),
        Bun.write(join(missingDir, 'metrics.json'), JSON.stringify(metrics(9, 35)))
      ])

      const baselineRenderThread = await readAdjacentRenderThread(join(baseDir, 'metrics.json'))
      const candidateRenderThread = await readAdjacentRenderThread(join(candDir, 'metrics.json'))
      const missingRenderThread = await readAdjacentRenderThread(join(missingDir, 'metrics.json'))
      expect(baselineRenderThread).toBe('main')
      expect(candidateRenderThread).toBe('worker')
      expect(missingRenderThread).toBeNull()

      const mixed = compareNavigationMetrics(metrics(10, 40), metrics(8, 30), {
        baselineRenderThread,
        candidateRenderThread
      })
      expect(mixed.baselineRenderThread).toBe('main')
      expect(mixed.candidateRenderThread).toBe('worker')
      expect(mixed.renderThreadMismatch).toBe(true)

      const matched = compareNavigationMetrics(metrics(10, 40), metrics(8, 30), {
        baselineRenderThread: 'worker',
        candidateRenderThread: 'worker'
      })
      expect(matched.renderThreadMismatch).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
