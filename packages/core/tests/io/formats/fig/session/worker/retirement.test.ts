import { expect, test } from 'bun:test'

import { populationPort } from '#core-tests/helpers/fig/population-worker'

import { exportFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'

import { deserializeSceneGraph, serializeSceneGraph } from '#core/kiwi/fig/parse/transfer'
import {
  createFigPopulationWorker,
  createPopulationWorkerClient,
  type FigPopulationWorkerTelemetry,
  registerFigPopulationWorker,
  releaseFigPopulationWorker,
  stopFigReaderWorker
} from '#core/kiwi/fig/population/client'
import {
  hasPendingReaderPages,
  recoverReaderPage,
  registerReaderRecovery
} from '#core/kiwi/fig/session/document-state'
import { openReaderSession } from '#core/kiwi/fig/session/reader'

async function threePageGraph() {
  await initCodec()
  const source = new SceneGraph()
  source.createNode('RECTANGLE', source.getPages()[0].id, { name: 'First' })
  source.createNode('RECTANGLE', source.addPage('Second').id, { name: 'Second' })
  source.createNode('RECTANGLE', source.addPage('Third').id, { name: 'Third' })
  const bytes = await exportFigFile(source)

  const backend = openReaderSession(bytes.slice().buffer, 'first-page')
  const graph = deserializeSceneGraph(serializeSceneGraph(backend.graph))
  registerReaderRecovery(graph, bytes.slice().buffer, structuredClone(backend.checkpoint()))
  return { backend, graph }
}

async function threePageWorkerFixture() {
  const { backend, graph } = await threePageGraph()
  const worker = populationPort()
  let stopped = false
  registerFigPopulationWorker(graph, worker.worker, worker.port, () => {
    stopped = true
  })
  const client = createFigPopulationWorker(graph)
  if (!client) throw new Error('Expected registered population worker')
  return { backend, graph, worker, client, stopped: () => stopped }
}

async function startConcurrentPageLoads() {
  const fixture = await threePageWorkerFixture()
  const { backend, graph, worker, client } = fixture
  const [, second, third] = graph.getPages()
  const firstLoad = client.populate(second.id)
  const firstReq = worker.request()
  const secondLoad = client.populate(third.id)
  const secondReq = worker.request()
  const secondResult = backend.populate(second.id)
  const thirdResult = backend.populate(third.id)
  return {
    ...fixture,
    second,
    third,
    firstLoad,
    firstReq,
    secondLoad,
    secondReq,
    secondResult,
    thirdResult
  }
}

function sendPopulationResult(
  worker: ReturnType<typeof populationPort>,
  req: ReturnType<ReturnType<typeof populationPort>['request']>,
  result: ReturnType<ReturnType<typeof openReaderSession>['populate']>,
  options: { complete?: boolean; baseRevision?: number } = {}
): void {
  worker.send({
    type: 'population-result',
    requestId: req.requestId,
    baseRevision: options.baseRevision ?? req.baseRevision,
    complete: options.complete ?? false,
    ...structuredClone(result)
  })
}

function recordWorkerTelemetry() {
  const events: FigPopulationWorkerTelemetry[] = []
  const listener = (event: Event) => {
    if (event instanceof CustomEvent) events.push(event.detail as FigPopulationWorkerTelemetry)
  }
  globalThis.addEventListener('openpencil:fig-population-worker', listener)
  return {
    terminatedCount: () => events.filter((event) => event.event === 'terminated').length,
    stop: () => globalThis.removeEventListener('openpencil:fig-population-worker', listener)
  }
}

async function populateToCompletion(stopWorker?: () => void) {
  const { backend, graph } = await threePageGraph()
  const worker = populationPort()
  const client = createPopulationWorkerClient(graph, worker.worker, worker.port, stopWorker)
  const secondId = graph.getPages()[1].id
  const pending = client.populate(secondId)
  sendPopulationResult(worker, worker.request(), backend.populate(secondId), { complete: true })
  expect(await pending).toBe(true)
  return { graph, worker, client }
}

test('worker client retires its session once populated nodes cross the worker limit', async () => {
  const { backend, graph, worker, client, stopped } = await threePageWorkerFixture()
  // Pre-fill graph.nodes so loading page 2 crosses the 100k worker node limit.
  const template = graph.getPages()[0]
  for (let index = 0; index < 100_000; index++) {
    graph.nodes.set(`filler-${index}`, { ...template, id: `filler-${index}`, childIds: [] })
  }
  try {
    const secondId = graph.getPages()[1].id
    const pending = client.populate(secondId)
    sendPopulationResult(worker, worker.request(), backend.populate(secondId))
    expect(await pending).toBe(true)
    expect(worker.retired()).toBe(true)
    expect(await client.populate(graph.getPages()[2].id)).toBeNull()
    // Fallback calls terminate() on the retired handle; stopFigReaderWorker must still reach stopWorker.
    client.terminate()
    stopFigReaderWorker(graph)
    expect(stopped()).toBe(true)
  } finally {
    releaseFigPopulationWorker(graph)
  }
})

test('worker client defers reader completion and retirement until concurrent loads settle', async () => {
  const {
    graph,
    worker,
    client,
    firstLoad,
    firstReq,
    secondLoad,
    secondReq,
    secondResult,
    thirdResult
  } = await startConcurrentPageLoads()
  try {
    sendPopulationResult(worker, firstReq, secondResult, { complete: true })
    expect(await firstLoad).toBe(true)
    // Still has secondLoad in flight, so neither retirement nor completion may run yet.
    expect(worker.retired()).toBe(false)
    expect(hasPendingReaderPages(graph)).toBe(true)

    sendPopulationResult(worker, secondReq, thirdResult, { complete: true })
    expect(await secondLoad).toBe(true)
    expect(worker.retired()).toBe(true)
    expect(hasPendingReaderPages(graph)).toBe(false)
  } finally {
    client.terminate()
    releaseFigPopulationWorker(graph)
  }
})

test('rolled-back concurrent load keeps recovery bytes intact in either arrival order', async () => {
  // Order 1: first completes with complete=true, second rolls back as stale.
  const firstRun = await startConcurrentPageLoads()
  try {
    sendPopulationResult(firstRun.worker, firstRun.firstReq, firstRun.secondResult, {
      complete: true
    })
    expect(await firstRun.firstLoad).toBe(true)
    sendPopulationResult(firstRun.worker, firstRun.secondReq, firstRun.thirdResult, {
      complete: true,
      baseRevision: firstRun.secondReq.baseRevision + 1
    })
    expect(await firstRun.secondLoad).toBeNull()
    expect(firstRun.worker.retired()).toBe(true)
    expect(hasPendingReaderPages(firstRun.graph)).toBe(true)
    expect(recoverReaderPage(firstRun.graph, firstRun.third.id)).toBe(true)
    expect(firstRun.graph.getChildren(firstRun.third.id)[0]?.name).toBe('Third')
  } finally {
    firstRun.client.terminate()
    releaseFigPopulationWorker(firstRun.graph)
  }

  // Order 2: first rolls back as stale; diverged worker retires and settles sibling loads without poisoning checkpoint.
  const secondRun = await startConcurrentPageLoads()
  try {
    sendPopulationResult(secondRun.worker, secondRun.firstReq, secondRun.secondResult, {
      baseRevision: secondRun.firstReq.baseRevision + 1
    })
    expect(await secondRun.firstLoad).toBeNull()
    expect(await secondRun.secondLoad).toBeNull()
    expect(secondRun.worker.retired()).toBe(true)
    // Late response from the retired worker is ignored and cannot poison recovery state.
    sendPopulationResult(secondRun.worker, secondRun.secondReq, secondRun.thirdResult, {
      complete: true
    })
    expect(hasPendingReaderPages(secondRun.graph)).toBe(true)
    expect(recoverReaderPage(secondRun.graph, secondRun.second.id)).toBe(true)
    expect(recoverReaderPage(secondRun.graph, secondRun.third.id)).toBe(true)
    expect(secondRun.graph.getChildren(secondRun.second.id)[0]?.name).toBe('Second')
    expect(secondRun.graph.getChildren(secondRun.third.id)[0]?.name).toBe('Third')
  } finally {
    secondRun.client.terminate()
    releaseFigPopulationWorker(secondRun.graph)
  }
})

test('owned worker client terminate and stop only dispose and emit once', () => {
  const telemetry = recordWorkerTelemetry()
  try {
    const owned = populationPort()
    const client = createPopulationWorkerClient(new SceneGraph(), owned.worker, owned.port)
    client.terminate()
    client.terminate()
    client.stop()
    expect(owned.counts()).toEqual({ retire: 0, dispose: 1, close: 1, terminate: 1 })
    expect(telemetry.terminatedCount()).toBe(1)
  } finally {
    telemetry.stop()
  }
})

test('owned worker client retired on completion closes its port and ignores later terminate or stop', async () => {
  const telemetry = recordWorkerTelemetry()
  try {
    const { graph, worker, client } = await populateToCompletion()
    try {
      expect(worker.counts()).toEqual({ retire: 0, dispose: 1, close: 1, terminate: 1 })
      client.terminate()
      client.stop()
      expect(worker.counts()).toEqual({ retire: 0, dispose: 1, close: 1, terminate: 1 })
      expect(telemetry.terminatedCount()).toBe(0)
    } finally {
      client.terminate()
      releaseFigPopulationWorker(graph)
    }
  } finally {
    telemetry.stop()
  }
})

test('shared worker client terminate retires once and ignores later terminate or stop', () => {
  const telemetry = recordWorkerTelemetry()
  try {
    const shared = populationPort()
    let stopCalls = 0
    const client = createPopulationWorkerClient(
      new SceneGraph(),
      shared.worker,
      shared.port,
      () => {
        stopCalls++
      }
    )
    client.terminate()
    client.terminate()
    client.stop()
    expect(shared.counts()).toEqual({ retire: 1, dispose: 0, close: 0, terminate: 0 })
    expect(stopCalls).toBe(0)
    expect(telemetry.terminatedCount()).toBe(1)
  } finally {
    telemetry.stop()
  }
})

test('shared worker client retired on completion ignores terminate and runs stop once', async () => {
  const telemetry = recordWorkerTelemetry()
  try {
    let stopCalls = 0
    const { graph, worker, client } = await populateToCompletion(() => {
      stopCalls++
    })
    try {
      client.terminate()
      client.terminate()
      expect(worker.counts()).toEqual({ retire: 1, dispose: 0, close: 0, terminate: 0 })
      expect(stopCalls).toBe(0)
      expect(telemetry.terminatedCount()).toBe(0)
      client.stop()
      client.stop()
      expect(stopCalls).toBe(1)
      expect(telemetry.terminatedCount()).toBe(1)
    } finally {
      client.stop()
      releaseFigPopulationWorker(graph)
    }
  } finally {
    telemetry.stop()
  }
})
