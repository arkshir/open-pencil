import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { noop } from 'es-toolkit'

import type { CanvasKit, TypefaceFontProvider } from '@open-pencil/canvaskit'
import { SceneGraph } from '@open-pencil/scene-graph'
import { asDouble } from '@open-pencil/test-support/doubles'
import { FIXTURES } from '@open-pencil/test-support/paths'

import { FontManager, type FontReplicationUpdate } from '#core/text'

function fixtureBuffer(file: string): ArrayBuffer {
  const bytes = readFileSync(join(FIXTURES, 'fonts', file))
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function fakeFontBuffer(seed: number, length = 32): ArrayBuffer {
  const bytes = new Uint8Array(length)
  bytes[0] = 0x00
  bytes[1] = 0x01
  bytes[2] = 0x00
  bytes[3] = 0x00
  for (let i = 4; i < length; i++) bytes[i] = (seed + i - 4) & 0xff
  return bytes.buffer
}

function cloneWithTransfer(update: FontReplicationUpdate): FontReplicationUpdate {
  const transfer = update.files.map((file) => file.data)
  return structuredClone(update, transfer.length > 0 ? { transfer } : undefined)
}

function recordingCanvasKit() {
  const calls: Array<{ family: string; byteLength: number; firstPayload: number }> = []
  const provider = asDouble<TypefaceFontProvider>({
    registerFont(data: ArrayBuffer, family: string) {
      const view = new Uint8Array(data)
      calls.push({ family, byteLength: data.byteLength, firstPayload: view[4] ?? 0 })
    },
    delete: noop
  })
  const ck = asDouble<CanvasKit>({
    TypefaceFontProvider: { Make: () => provider }
  })
  return { ck, provider, calls }
}

describe('FontManager replication contract', () => {
  test('replays existing faces on subscribe, streams incremental updates deduplicated by file identity, and never detaches source buffers', async () => {
    const source = new FontManager()
    source.setOnlineFontProviders({})
    const target = new FontManager()
    target.setOnlineFontProviders({})

    const interVar = fixtureBuffer('InterVariable-Named.ttf')
    const interVarByteLength = interVar.byteLength
    const interVarHead = Array.from(new Uint8Array(interVar, 0, 16))
    const interVarCopy = interVar.slice(0)

    await source.markLoaded('AcmeVar', 'Regular', interVar, 'registered')
    await source.markLoaded('AcmeVar', 'Bold', interVarCopy, 'registered')

    const updates: FontReplicationUpdate[] = []
    const stop = source.subscribeReplication((update) => {
      const cloned = cloneWithTransfer(update)
      updates.push(cloned)
      target.applyReplication(cloned)
    })

    try {
      // Initial replay sends the variable font binary once for both weights.
      expect(updates).toHaveLength(1)
      expect(updates[0].files).toHaveLength(1)
      expect(updates[0].faces.map((f) => `${f.family}|${f.style}`)).toEqual([
        'AcmeVar|Regular',
        'AcmeVar|Bold'
      ])
      expect(updates[0].faces[0].fileId).toBe(updates[0].faces[1].fileId)

      // Source buffers remain un-detached and byte-identical after structuredClone transfer.
      expect(interVar.byteLength).toBe(interVarByteLength)
      expect(Array.from(new Uint8Array(interVar, 0, 16))).toEqual(interVarHead)
      expect(interVarCopy.byteLength).toBe(interVarByteLength)
      expect(source.loadedData('AcmeVar', 'Regular')?.byteLength).toBe(interVarByteLength)

      // Target shares a single ArrayBuffer instance across both styles and keeps variation axes.
      expect(target.loadedData('AcmeVar', 'Regular')).toBe(target.loadedData('AcmeVar', 'Bold'))
      expect(target.familyVariation('AcmeVar')?.axes).toEqual(
        source.familyVariation('AcmeVar')?.axes
      )
      expect(target.namedInstanceVariations('AcmeVar', 'Bold')).toEqual(
        source.namedInstanceVariations('AcmeVar', 'Bold')
      )

      // Registering another style referencing the same bytes sends zero new file payloads.
      await source.markLoaded('AcmeVar', 'Medium', interVar, 'registered')
      expect(updates).toHaveLength(2)
      expect(updates[1].files).toHaveLength(0)
      expect(updates[1].faces).toHaveLength(1)
      expect(updates[1].faces[0].style).toBe('Medium')
      expect(target.loadedData('AcmeVar', 'Medium')).toBe(target.loadedData('AcmeVar', 'Regular'))
    } finally {
      stop()
    }
  })

  test('replicates supplemental shards, shard ordering, markLoadedAhead, replaced-face fallbacks, and provider order', async () => {
    const source = new FontManager()
    source.setOnlineFontProviders({})
    const liveTarget = new FontManager()
    liveTarget.setOnlineFontProviders({})
    const liveCK = recordingCanvasKit()
    const liveProvider = liveTarget.acquireProvider(liveCK.ck)

    const primary = fakeFontBuffer(1, 40)
    const replacement = fakeFontBuffer(2, 44)
    const shardLate = fakeFontBuffer(3, 48)
    const shardEarly = fakeFontBuffer(4, 52)
    const ahead = fakeFontBuffer(5, 56)

    const stop = source.subscribeReplication((update) => {
      liveTarget.applyReplication(cloneWithTransfer(update))
    })

    try {
      await source.markLoaded('Sharded', 'Regular', primary, 'cache')
      // Replace primary with a newer file; old primary becomes replaced fallback.
      await source.markLoaded('Sharded', 'Regular', replacement, 'registered')
      // Add shards out of rule order; order 1 must precede order 2 and replaced comes last.
      await source.addFaceShard('Sharded', 'Regular', shardLate, 2)
      await source.addFaceShard('Sharded', 'Regular', shardEarly, 1)

      const shardSeeds = (mgr: FontManager, family: string, style: string) =>
        mgr.shardData(family, style).map((buf) => new Uint8Array(buf)[4])

      expect(shardSeeds(source, 'Sharded', 'Regular')).toEqual([4, 3, 1])
      expect(shardSeeds(liveTarget, 'Sharded', 'Regular')).toEqual([4, 3, 1])
      // Both use per-file render families because the family had a replaced face.
      const primaryRenderFamily = liveTarget.renderFamily('Sharded', 'Regular')
      expect(primaryRenderFamily).not.toBe('Sharded')
      // Replaced primary (seed 1) must NOT be registered under the replacement's own render family;
      // only the replacement (2) and its non-replaced coverage shards (4, 3) join it.
      expect(
        liveCK.calls
          .filter((call) => call.family === primaryRenderFamily)
          .map((call) => call.firstPayload)
      ).toEqual([2, 4, 3])
      // All three supplemental files (ordered shards 4, 3 then replaced fallback 1) get shard names.
      const shardFamilies = liveTarget.renderShardFamilies('Sharded', 'Regular')
      expect(shardFamilies).toHaveLength(3)
      expect(
        shardFamilies.map(
          (family) => liveCK.calls.find((call) => call.family === family)?.firstPayload
        )
      ).toEqual([4, 3, 1])

      // Late-connecting worker replay matches live-streamed state exactly.
      const replayTarget = new FontManager()
      replayTarget.setOnlineFontProviders({})
      const replayStop = source.subscribeReplication((update) => {
        replayTarget.applyReplication(cloneWithTransfer(update))
      })
      replayStop()

      expect(shardSeeds(replayTarget, 'Sharded', 'Regular')).toEqual([4, 3, 1])
      expect(
        new Uint8Array(replayTarget.loadedData('Sharded', 'Regular') ?? new ArrayBuffer(0))[4]
      ).toBe(2)
      expect(replayTarget.renderFamily('Sharded', 'Regular')).not.toBe('Sharded')

      // markLoadedAhead promotes `ahead` and demotes `replacement` as a non-replaced ordered shard.
      const genBefore = liveTarget.generation()
      await source.markLoadedAhead('Sharded', 'Regular', ahead, 0)
      expect(liveTarget.generation()).toBeGreaterThan(genBefore)
      expect(shardSeeds(source, 'Sharded', 'Regular')).toEqual([2, 4, 3, 1])
      expect(shardSeeds(liveTarget, 'Sharded', 'Regular')).toEqual([2, 4, 3, 1])
      expect(
        new Uint8Array(liveTarget.loadedData('Sharded', 'Regular') ?? new ArrayBuffer(0))[4]
      ).toBe(5)
      // All 5 distinct files are preserved un-detached on source.
      expect([primary, replacement, shardLate, shardEarly, ahead].map((b) => b.byteLength)).toEqual(
        [40, 44, 48, 52, 56]
      )
    } finally {
      stop()
      liveTarget.releaseProvider(liveProvider)
    }
  })

  test('replicates missing faces, CJK/Arabic fallback families, and suppresses re-entrant emits when source equals target', async () => {
    const source = new FontManager()
    source.setOnlineFontProviders({})
    const target = new FontManager()
    target.setOnlineFontProviders({})

    const stop = source.subscribeReplication((update) => {
      target.applyReplication(cloneWithTransfer(update))
    })

    try {
      expect(await source.loadFont('NoSuchFontEver', 'Regular')).toBeNull()
      expect(source.isFaceMissing('NoSuchFontEver', 'Regular')).toBe(true)
      expect(target.isFaceMissing('NoSuchFontEver', 'Regular')).toBe(true)

      source.setCJKFallbackFamily('Noto Sans SC')
      source.setArabicFallbackFamily('Noto Naskh Arabic')
      expect(target.getCJKFallbackFamilies()).toEqual(['Noto Sans SC'])
      expect(target.getArabicFallbackFamilies()).toEqual(['Noto Naskh Arabic'])

      // Script-specific CJK fallback loading (e.g. 'cjk-sc') replicates to cjkFallbackFamilies, not Arabic.
      const scSource = new FontManager()
      scSource.setOnlineFontProviders({})
      const scTarget = new FontManager()
      scTarget.setOnlineFontProviders({})
      const scBytes = fakeFontBuffer(11, 40)
      scSource.setHostFontLoader((family) =>
        Promise.resolve(family === 'PingFang SC' ? scBytes : null)
      )
      scSource.setFallbackUserAgent('Macintosh')
      const stopSC = scSource.subscribeReplication((update) => {
        scTarget.applyReplication(cloneWithTransfer(update))
      })
      try {
        await scSource.ensureFallbackPack(['cjk-sc'], '汉')
        expect(scTarget.getCJKFallbackFamilies()).toContain('PingFang SC')
        expect(scTarget.getArabicFallbackFamilies()).toEqual([])
      } finally {
        stopSC()
      }

      // Loading the previously missing face clears missingFaces on the target too.
      const faceBytes = fakeFontBuffer(9, 36)
      await source.markLoaded('NoSuchFontEver', 'Regular', faceBytes)
      expect(target.isFaceMissing('NoSuchFontEver', 'Regular')).toBe(false)
      expect(target.isStyleLoaded('NoSuchFontEver', 'Regular')).toBe(true)

      // Applying back onto the same FontManager never loops or bumps generation on identical state.
      let selfEmitCount = 0
      const selfStop = source.subscribeReplication((update) => {
        selfEmitCount++
        const result = source.applyReplication(cloneWithTransfer(update))
        expect(result.changed).toBe(false)
      })
      selfStop()
      expect(selfEmitCount).toBe(1)
    } finally {
      stop()
    }
  })

  test('tracks ref-counted blocked nodes, exposes blockedNodeIds, emits onNodesBlocked once per transition, and applies quietly on mirror graphs', () => {
    const manager = new FontManager()
    const sourceGraph = new SceneGraph()
    const mirrorGraph = new SceneGraph()

    const blockedEvents: string[][] = []
    const unblockedEvents: string[][] = []
    const stopBlocked = manager.onNodesBlocked((graph, ids) => {
      if (graph === sourceGraph) blockedEvents.push([...ids])
    })
    const stopUnblocked = manager.onNodesUnblocked((graph, ids) => {
      if (graph === sourceGraph) unblockedEvents.push([...ids])
    })

    try {
      manager.blockNodesUntilFontsResolve(sourceGraph, ['n1', 'n1', 'n2'])
      expect(blockedEvents).toEqual([['n1', 'n2']])
      expect(manager.blockedNodeIds(sourceGraph).sort()).toEqual(['n1', 'n2'])

      // First unblock on n1 drops hold count 2 -> 1 (still blocked).
      manager.unblockNodes(sourceGraph, ['n1'])
      expect(unblockedEvents).toEqual([])
      expect(manager.isNodeBlocked(sourceGraph, 'n1')).toBe(true)

      // Second unblock drops 1 -> 0.
      manager.unblockNodes(sourceGraph, ['n1', 'n2'])
      expect(unblockedEvents).toEqual([['n1', 'n2']])
      expect(manager.blockedNodeIds(sourceGraph)).toEqual([])

      // Quiet applyBlockedNodes updates mirrorGraph without triggering listeners.
      const mirrorEvents: string[] = []
      const stopMirrorB = manager.onNodesBlocked((g, ids) => {
        if (g === mirrorGraph) mirrorEvents.push(`b:${ids.join(',')}`)
      })
      const stopMirrorU = manager.onNodesUnblocked((g, ids) => {
        if (g === mirrorGraph) mirrorEvents.push(`u:${ids.join(',')}`)
      })
      try {
        expect(manager.applyBlockedNodes(mirrorGraph, { replace: ['a', 'b'] }).sort()).toEqual([
          'a',
          'b'
        ])
        expect(manager.isNodeBlocked(mirrorGraph, 'a')).toBe(true)
        expect(
          manager.applyBlockedNodes(mirrorGraph, { block: ['a', 'c'], unblock: ['b'] }).sort()
        ).toEqual(['b', 'c'])
        expect(manager.blockedNodeIds(mirrorGraph).sort()).toEqual(['a', 'c'])
        expect(mirrorEvents).toEqual([])
      } finally {
        stopMirrorB()
        stopMirrorU()
      }
    } finally {
      stopBlocked()
      stopUnblocked()
    }
  })
})
