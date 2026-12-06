import type { FontFamilyStyle } from '@open-pencil/scene-graph/font-style'

import type { FontFallbackScript } from '#core/text/fallbacks'
import { sameFontFile } from '#core/text/font/reads'
import type { FontLoadedSource } from '#core/text/font/sources'

/** Deduplicated font binary carried once per `fileId` over a replication stream. */
export interface FontReplicationFile {
  fileId: number
  /** Independent `ArrayBuffer` copy (`slice(0)`); safe to transfer without detaching source state. */
  data: ArrayBuffer
}

/** One supplemental or replaced font file belonging to a replicated `family|style` face, in order. */
export interface FontReplicationShard {
  fileId: number
  replaced: boolean
  order?: number
}

/** Complete replication state for one `family|style` face. */
export interface FontReplicationFace {
  family: string
  style: string
  fileId: number
  source?: FontLoadedSource
  inferred: boolean
  familyReplaced: boolean
  shards: FontReplicationShard[]
}

/** Initial-replay or incremental replication batch emitted by `FontManager.subscribeReplication`. */
export interface FontReplicationUpdate {
  files: FontReplicationFile[]
  faces: FontReplicationFace[]
  missingFaces?: FontFamilyStyle[]
  cjkFallbackFamilies?: string[]
  arabicFallbackFamilies?: string[]
}

/** Summary of state changes produced by `FontManager.applyReplication`. */
export interface FontReplicationResult {
  changed: boolean
  families: string[]
  cjkFallbacksChanged: boolean
  arabicFallbacksChanged: boolean
}

/** Subscriber receiving initial replay and subsequent incremental font replication batches. */
export type FontReplicationListener = (update: FontReplicationUpdate) => void

/** Quiet host-to-worker blocked-node mutation applied to a mirrored `SceneGraph`. */
export interface BlockedNodesUpdate {
  replace?: readonly string[]
  block?: readonly string[]
  unblock?: readonly string[]
}

/** Mutable `FontManager` fields read during replay/emit and updated during replication apply. */
export interface FontReplicationState {
  readonly loadedFamilies: Map<string, ArrayBuffer>
  readonly loadedFamilyNames: Set<string>
  readonly loadedFamilySources: Map<string, FontLoadedSource>
  readonly missingFaces: Set<string>
  readonly supplementalFamilyData: Map<string, ArrayBuffer[]>
  readonly replacedFamilies: Set<string>
  readonly replacedFileData: Map<string, Set<ArrayBuffer>>
  readonly shardOrder: WeakMap<ArrayBuffer, number>
  readonly inferredFaces: Set<string>
  cjkFallbackFamilies: string[]
  arabicFallbackFamilies: string[]
}

function splitFaceKey(key: string): FontFamilyStyle {
  const separator = key.indexOf('|')
  return { family: key.slice(0, separator), style: key.slice(separator + 1) }
}

function sameList<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false
  return true
}

function sameBufferSet(
  left: ReadonlySet<ArrayBuffer> | undefined,
  right: ReadonlySet<ArrayBuffer>
): boolean {
  if ((left?.size ?? 0) !== right.size) return false
  for (const item of right) if (!left?.has(item)) return false
  return true
}

function buildReplicationUpdate(
  files: FontReplicationFile[],
  faces: FontReplicationFace[],
  extras: {
    missingFaces?: FontFamilyStyle[]
    cjkFallbackFamilies?: string[]
    arabicFallbackFamilies?: string[]
  }
): FontReplicationUpdate {
  const update: FontReplicationUpdate = { files, faces }
  if (extras.missingFaces) update.missingFaces = extras.missingFaces
  if (extras.cjkFallbackFamilies) update.cjkFallbackFamilies = extras.cjkFallbackFamilies
  if (extras.arabicFallbackFamilies) update.arabicFallbackFamilies = extras.arabicFallbackFamilies
  return update
}

function cloneFaces(faces: readonly FontReplicationFace[]): FontReplicationFace[] {
  return faces.map((face) => ({
    ...face,
    shards: face.shards.map((shard) => ({ ...shard }))
  }))
}

/**
 * Tracks deduplicated font file identities (`fileId`), per-subscriber sent sets, batched emission,
 * and incoming file resolution for `FontManager`. Performs zero buffer cloning or byte scanning
 * while no replication subscriber is attached.
 */
export class FontReplicationTracker {
  private nextFileId = 1
  private readonly bufferIds = new WeakMap<ArrayBuffer, number>()
  private readonly filesById = new Map<number, ArrayBuffer>()
  private readonly filesByLength = new Map<number, Array<{ id: number; buffer: ArrayBuffer }>>()
  private readonly listeners = new Map<FontReplicationListener, Set<number>>()
  private readonly receivedFiles = new Map<number, ArrayBuffer>()
  private batchDepth = 0
  private applying = false
  private readonly pendingFaces = new Set<string>()
  private readonly pendingMissing = new Set<string>()
  private pendingCJK = false
  private pendingArabic = false

  hasListeners(): boolean {
    return this.listeners.size > 0
  }

  /** Assigns or reuses a stable `fileId` by object identity first, then byte-for-byte equality. */
  fileIdFor(buffer: ArrayBuffer): number {
    const cached = this.bufferIds.get(buffer)
    if (cached !== undefined) return cached
    const bucket = this.filesByLength.get(buffer.byteLength)
    if (bucket) {
      for (const entry of bucket) {
        if (sameFontFile(entry.buffer, buffer)) {
          this.bufferIds.set(buffer, entry.id)
          return entry.id
        }
      }
    }
    const id = this.nextFileId++
    this.bufferIds.set(buffer, id)
    this.filesById.set(id, buffer)
    if (bucket) bucket.push({ id, buffer })
    else this.filesByLength.set(buffer.byteLength, [{ id, buffer }])
    return id
  }

  private indexStateBuffers(state: FontReplicationState): void {
    for (const data of state.loadedFamilies.values()) this.fileIdFor(data)
    for (const list of state.supplementalFamilyData.values()) {
      for (const data of list) this.fileIdFor(data)
    }
  }

  private canonicalizeIncoming(fileId: number, data: ArrayBuffer): ArrayBuffer {
    const existingForId = this.receivedFiles.get(fileId)
    if (existingForId && sameFontFile(existingForId, data)) return existingForId
    const bucket = this.filesByLength.get(data.byteLength)
    if (bucket) {
      for (const entry of bucket) {
        if (sameFontFile(entry.buffer, data)) {
          this.receivedFiles.set(fileId, entry.buffer)
          return entry.buffer
        }
      }
    }
    this.fileIdFor(data)
    this.receivedFiles.set(fileId, data)
    return data
  }

  private describeFace(state: FontReplicationState, key: string): FontReplicationFace | null {
    const primary = state.loadedFamilies.get(key)
    if (!primary) return null
    const { family, style } = splitFaceKey(key)
    const source = state.loadedFamilySources.get(key)
    const replaced = state.replacedFileData.get(key)
    const shards: FontReplicationShard[] = (state.supplementalFamilyData.get(key) ?? []).map(
      (buffer) => {
        const order = state.shardOrder.get(buffer)
        const shard: FontReplicationShard = {
          fileId: this.fileIdFor(buffer),
          replaced: replaced?.has(buffer) ?? false
        }
        if (order !== undefined) shard.order = order
        return shard
      }
    )
    const face: FontReplicationFace = {
      family,
      style,
      fileId: this.fileIdFor(primary),
      inferred: state.inferredFaces.has(key),
      familyReplaced: state.replacedFamilies.has(family),
      shards
    }
    if (source !== undefined) face.source = source
    return face
  }

  private filesForSubscriber(
    sentFileIds: Set<number>,
    faces: readonly FontReplicationFace[]
  ): FontReplicationFile[] {
    const files: FontReplicationFile[] = []
    const include = (fileId: number) => {
      if (sentFileIds.has(fileId)) return
      const source = this.filesById.get(fileId)
      if (!source) return
      sentFileIds.add(fileId)
      // Always clone so a caller may transfer `data` across postMessage without detaching source.
      files.push({ fileId, data: source.slice(0) })
    }
    for (const face of faces) {
      include(face.fileId)
      for (const shard of face.shards) include(shard.fileId)
    }
    return files
  }

  subscribe(state: FontReplicationState, listener: FontReplicationListener): () => void {
    const sentFileIds = new Set<number>()
    this.listeners.set(listener, sentFileIds)

    const faces: FontReplicationFace[] = []
    for (const key of state.loadedFamilies.keys()) {
      const face = this.describeFace(state, key)
      if (face) faces.push(face)
    }
    const missingFaces =
      state.missingFaces.size > 0 ? Array.from(state.missingFaces, splitFaceKey) : undefined
    const cjkFallbackFamilies =
      state.cjkFallbackFamilies.length > 0 ? [...state.cjkFallbackFamilies] : undefined
    const arabicFallbackFamilies =
      state.arabicFallbackFamilies.length > 0 ? [...state.arabicFallbackFamilies] : undefined

    if (faces.length > 0 || missingFaces || cjkFallbackFamilies || arabicFallbackFamilies) {
      const update = buildReplicationUpdate(this.filesForSubscriber(sentFileIds, faces), faces, {
        missingFaces,
        cjkFallbackFamilies,
        arabicFallbackFamilies
      })
      try {
        listener(update)
      } catch (error) {
        this.listeners.delete(listener)
        throw error
      }
    }

    return () => {
      this.listeners.delete(listener)
    }
  }

  batch<T>(state: FontReplicationState, run: () => T): T {
    this.batchDepth++
    try {
      return run()
    } finally {
      this.batchDepth--
      if (this.batchDepth === 0) this.flush(state)
    }
  }

  noteFace(state: FontReplicationState, key: string): void {
    if (this.applying || this.listeners.size === 0) return
    this.pendingMissing.delete(key)
    this.pendingFaces.add(key)
    if (this.batchDepth === 0) this.flush(state)
  }

  noteMissing(state: FontReplicationState, key: string): void {
    if (this.applying || this.listeners.size === 0) return
    this.pendingMissing.add(key)
    if (this.batchDepth === 0) this.flush(state)
  }

  noteFallback(state: FontReplicationState, script: FontFallbackScript): void {
    if (this.applying || this.listeners.size === 0) return
    if (script === 'arabic') this.pendingArabic = true
    else this.pendingCJK = true
    if (this.batchDepth === 0) this.flush(state)
  }

  private hasPending(): boolean {
    return (
      this.pendingFaces.size > 0 ||
      this.pendingMissing.size > 0 ||
      this.pendingCJK ||
      this.pendingArabic
    )
  }

  private clearPending(): void {
    this.pendingFaces.clear()
    this.pendingMissing.clear()
    this.pendingCJK = false
    this.pendingArabic = false
  }

  private flush(state: FontReplicationState): void {
    if (this.applying || this.listeners.size === 0 || !this.hasPending()) {
      this.clearPending()
      return
    }

    const faces: FontReplicationFace[] = []
    for (const key of this.pendingFaces) {
      const face = this.describeFace(state, key)
      if (face) faces.push(face)
    }
    const missingFaces =
      this.pendingMissing.size > 0 ? Array.from(this.pendingMissing, splitFaceKey) : undefined
    const cjkFallbackFamilies = this.pendingCJK ? [...state.cjkFallbackFamilies] : undefined
    const arabicFallbackFamilies = this.pendingArabic
      ? [...state.arabicFallbackFamilies]
      : undefined
    this.clearPending()

    if (faces.length === 0 && !missingFaces && !cjkFallbackFamilies && !arabicFallbackFamilies) {
      return
    }

    for (const [listener, sentFileIds] of Array.from(this.listeners.entries())) {
      if (!this.listeners.has(listener)) continue
      listener(
        buildReplicationUpdate(this.filesForSubscriber(sentFileIds, faces), cloneFaces(faces), {
          missingFaces: missingFaces?.map((item) => ({ ...item })),
          cjkFallbackFamilies: cjkFallbackFamilies ? [...cjkFallbackFamilies] : undefined,
          arabicFallbackFamilies: arabicFallbackFamilies ? [...arabicFallbackFamilies] : undefined
        })
      )
    }
  }

  apply(
    state: FontReplicationState,
    update: FontReplicationUpdate,
    registerInCanvasKit: (family: string, data: ArrayBuffer) => void
  ): FontReplicationResult {
    this.applying = true
    try {
      if (update.files.length > 0) {
        this.indexStateBuffers(state)
        for (const file of update.files) this.canonicalizeIncoming(file.fileId, file.data)
      }

      const changedFamilies = new Set<string>()
      for (const face of update.faces) {
        const primary = this.receivedFiles.get(face.fileId)
        if (!primary) continue
        if (this.applyFace(state, face, primary, registerInCanvasKit)) {
          changedFamilies.add(face.family)
        }
      }

      for (const missing of update.missingFaces ?? []) {
        const key = `${missing.family}|${missing.style}`
        if (!state.loadedFamilies.has(key) && !state.missingFaces.has(key)) {
          state.missingFaces.add(key)
          changedFamilies.add(missing.family)
        }
      }

      let cjkFallbacksChanged = false
      if (
        update.cjkFallbackFamilies &&
        !sameList(state.cjkFallbackFamilies, update.cjkFallbackFamilies)
      ) {
        state.cjkFallbackFamilies = [...update.cjkFallbackFamilies]
        cjkFallbacksChanged = true
      }

      let arabicFallbacksChanged = false
      if (
        update.arabicFallbackFamilies &&
        !sameList(state.arabicFallbackFamilies, update.arabicFallbackFamilies)
      ) {
        state.arabicFallbackFamilies = [...update.arabicFallbackFamilies]
        arabicFallbacksChanged = true
      }

      return {
        changed: changedFamilies.size > 0 || cjkFallbacksChanged || arabicFallbacksChanged,
        families: Array.from(changedFamilies),
        cjkFallbacksChanged,
        arabicFallbacksChanged
      }
    } finally {
      this.applying = false
    }
  }

  private resolveIncomingShards(
    state: FontReplicationState,
    shards: readonly FontReplicationShard[]
  ): { buffers: ArrayBuffer[]; replaced: Set<ArrayBuffer>; orderChanged: boolean } {
    const buffers: ArrayBuffer[] = []
    const replaced = new Set<ArrayBuffer>()
    let orderChanged = false
    for (const shard of shards) {
      const buffer = this.receivedFiles.get(shard.fileId)
      if (!buffer) continue
      buffers.push(buffer)
      if (shard.replaced) replaced.add(buffer)
      if (shard.order !== undefined && state.shardOrder.get(buffer) !== shard.order) {
        state.shardOrder.set(buffer, shard.order)
        orderChanged = true
      }
    }
    return { buffers, replaced, orderChanged }
  }

  private applyFace(
    state: FontReplicationState,
    face: FontReplicationFace,
    primary: ArrayBuffer,
    registerInCanvasKit: (family: string, data: ArrayBuffer) => void
  ): boolean {
    const key = `${face.family}|${face.style}`
    const previousPrimary = state.loadedFamilies.get(key)
    const wasMissing = state.missingFaces.delete(key)
    const wasFamilyReplaced = state.replacedFamilies.has(face.family)
    const {
      buffers: nextShards,
      replaced: nextReplaced,
      orderChanged
    } = this.resolveIncomingShards(state, face.shards)

    // If the worker already had a different file registered first under `face.family` (e.g. a
    // bundled face superseded by an installed host face), mark the family replaced so CanvasKit
    // draws from each file's own unique render family name.
    const replacedLocally = previousPrimary !== undefined && !sameFontFile(previousPrimary, primary)
    const nextFamilyReplaced = wasFamilyReplaced || face.familyReplaced || replacedLocally

    const metadataChanged =
      previousPrimary !== primary ||
      (face.source !== undefined && state.loadedFamilySources.get(key) !== face.source) ||
      state.inferredFaces.has(key) !== face.inferred ||
      wasMissing ||
      wasFamilyReplaced !== nextFamilyReplaced
    const shardsChanged =
      orderChanged ||
      !sameList(state.supplementalFamilyData.get(key) ?? [], nextShards) ||
      !sameBufferSet(state.replacedFileData.get(key), nextReplaced)

    state.loadedFamilies.set(key, primary)
    state.loadedFamilyNames.add(face.family)
    if (face.source !== undefined) state.loadedFamilySources.set(key, face.source)
    if (face.inferred) state.inferredFaces.add(key)
    else state.inferredFaces.delete(key)
    if (nextFamilyReplaced) state.replacedFamilies.add(face.family)
    setOrDelete(state.supplementalFamilyData, key, nextShards.length > 0 ? nextShards : null)
    setOrDelete(state.replacedFileData, key, nextReplaced.size > 0 ? nextReplaced : null)

    registerInCanvasKit(face.family, primary)
    for (const shard of nextShards) registerInCanvasKit(face.family, shard)

    return metadataChanged || shardsChanged
  }
}

function setOrDelete<K, V>(map: Map<K, V>, key: K, value: V | null): void {
  if (value === null) map.delete(key)
  else map.set(key, value)
}

/** Applies a quiet blocked-node snapshot or delta and returns only the IDs whose visibility changed. */
export function applyBlockedNodesMap(
  current: Map<string, number> | undefined,
  update: BlockedNodesUpdate
): { next: Map<string, number> | null; changed: string[] } {
  const changed = new Set<string>()
  let next: Map<string, number>
  if (update.replace !== undefined) {
    const incoming = new Set(update.replace)
    if (current) {
      for (const id of current.keys()) if (!incoming.has(id)) changed.add(id)
    }
    next = new Map()
    for (const id of incoming) {
      next.set(id, 1)
      if (!current?.has(id)) changed.add(id)
    }
  } else {
    next = current ?? new Map()
  }
  for (const id of update.block ?? []) {
    if (!next.has(id)) {
      next.set(id, 1)
      changed.add(id)
    }
  }
  for (const id of update.unblock ?? []) {
    if (next.delete(id)) changed.add(id)
  }
  return { next: next.size > 0 ? next : null, changed: Array.from(changed) }
}
