import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import * as v from 'valibot'

import type { BenchmarkRenderThread } from './environment'
import type { NavigationMetrics } from './types'

const distributionSchema = v.object({
  count: v.number(),
  min: v.number(),
  median: v.number(),
  p95: v.number(),
  p99: v.number(),
  max: v.number(),
  mean: v.number()
})

const thresholdsSchema = v.object({
  over8Ms: v.number(),
  over16Ms: v.number(),
  over33Ms: v.number(),
  over50Ms: v.number()
})

const metricsSchema: v.GenericSchema<unknown, NavigationMetrics> = v.object({
  durationMs: v.number(),
  eventCount: v.number(),
  viewportUpdateCount: v.number(),
  renderCount: v.number(),
  displayFrameIntervalsMs: distributionSchema,
  renderFrameIntervalsMs: distributionSchema,
  renderDurationsMs: distributionSchema,
  eventToViewportMs: distributionSchema,
  eventToRenderEndMs: distributionSchema,
  zoomAnchorDriftPx: distributionSchema,
  maximumJumpPx: v.number(),
  finalInputToCrispMs: v.nullable(v.number()),
  scheduler: v.object({
    frameCount: v.number(),
    maximumJobsPerFrame: v.number(),
    maximumJobRenderMs: v.number(),
    overBudgetJobs: v.number(),
    maximumDeadlineOverrunMs: v.number(),
    cancelledJobs: v.number()
  }),
  longTasks: v.object({ count: v.number(), totalMs: v.number(), maximumMs: v.number() }),
  missedDisplayFrames: thresholdsSchema,
  renderGaps: thresholdsSchema
})

const environmentRenderThreadSchema = v.object({
  renderThread: v.optional(v.picklist(['worker', 'main']))
})

/** Read `renderThread` from the `environment.json` adjacent to a `metrics.json` file, if present. */
export async function readAdjacentRenderThread(
  metricsPath: string
): Promise<BenchmarkRenderThread | null> {
  let raw: string
  try {
    raw = await readFile(resolve(dirname(metricsPath), 'environment.json'), 'utf8')
  } catch {
    return null
  }
  const parsed = v.safeParse(v.pipe(v.string(), v.parseJson(), environmentRenderThreadSchema), raw)
  return parsed.success ? (parsed.output.renderThread ?? null) : null
}

/** Read metrics a previous `run` wrote. */
export async function readMetrics(path: string): Promise<NavigationMetrics> {
  return v.parse(v.pipe(v.string(), v.parseJson(), metricsSchema), await readFile(path, 'utf8'))
}

export interface MetricComparison {
  baseline: number | null
  candidate: number | null
  delta: number | null
  ratio: number | null
}

export interface NavigationComparisonOptions {
  baselineRenderThread?: BenchmarkRenderThread | null
  candidateRenderThread?: BenchmarkRenderThread | null
}

export interface NavigationComparison {
  baselineRenderThread: BenchmarkRenderThread | null
  candidateRenderThread: BenchmarkRenderThread | null
  renderThreadMismatch: boolean
  displayFrameP95Ms: MetricComparison
  displayFrameP99Ms: MetricComparison
  renderP95Ms: MetricComparison
  inputToRenderP95Ms: MetricComparison
  zoomAnchorDriftMaxPx: MetricComparison
  maximumJumpPx: MetricComparison
  finalInputToCrispMs: MetricComparison
  longTaskTotalMs: MetricComparison
}

function compare(baseline: number | null, candidate: number | null): MetricComparison {
  return {
    baseline,
    candidate,
    delta: baseline === null || candidate === null ? null : candidate - baseline,
    ratio: baseline === null || candidate === null || baseline === 0 ? null : candidate / baseline
  }
}

export function compareNavigationMetrics(
  baseline: NavigationMetrics,
  candidate: NavigationMetrics,
  options?: NavigationComparisonOptions
): NavigationComparison {
  const baselineRenderThread = options?.baselineRenderThread ?? null
  const candidateRenderThread = options?.candidateRenderThread ?? null
  const renderThreadMismatch =
    baselineRenderThread !== null &&
    candidateRenderThread !== null &&
    baselineRenderThread !== candidateRenderThread
  return {
    baselineRenderThread,
    candidateRenderThread,
    renderThreadMismatch,
    displayFrameP95Ms: compare(
      baseline.displayFrameIntervalsMs.p95,
      candidate.displayFrameIntervalsMs.p95
    ),
    displayFrameP99Ms: compare(
      baseline.displayFrameIntervalsMs.p99,
      candidate.displayFrameIntervalsMs.p99
    ),
    renderP95Ms: compare(baseline.renderDurationsMs.p95, candidate.renderDurationsMs.p95),
    inputToRenderP95Ms: compare(baseline.eventToRenderEndMs.p95, candidate.eventToRenderEndMs.p95),
    zoomAnchorDriftMaxPx: compare(baseline.zoomAnchorDriftPx.max, candidate.zoomAnchorDriftPx.max),
    maximumJumpPx: compare(baseline.maximumJumpPx, candidate.maximumJumpPx),
    finalInputToCrispMs: compare(baseline.finalInputToCrispMs, candidate.finalInputToCrispMs),
    longTaskTotalMs: compare(baseline.longTasks.totalMs, candidate.longTasks.totalMs)
  }
}
