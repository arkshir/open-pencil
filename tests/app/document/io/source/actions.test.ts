import { afterEach, describe, expect, test, vi } from 'bun:test'

import { exportFigFile, isFigPagePending, parseFigFile } from '@open-pencil/core/io/formats/fig'
import { parseFigBuffer, readFigArchiveMeta } from '@open-pencil/fig'
import { initCodec } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'
import { createDeferred } from '@open-pencil/std/async'
import { expectDefined } from '@open-pencil/test-support/assert'
import { asDouble } from '@open-pencil/test-support/doubles'
import { libraryResourcesPastedTwice } from '@open-pencil/test-support/library'

import * as saveTargets from '@/app/document/io/save/targets'
import { createEditorStore, type EditorStore } from '@/app/editor/session'
import * as storageSync from '@/app/storage/sync/persist'

const CLOUD = { providerId: 'cloud', containerId: 'workspace', documentId: 'document' }

let store: EditorStore

function storedDocument() {
  store = createEditorStore(new SceneGraph())
  store.setStorageDocumentSource(CLOUD, 'Untitled')
  return store
}

afterEach(() => store.dispose())

describe('renaming a document', () => {
  test('marks a stored document changed under its new name', () => {
    storedDocument().renameDocument('  Checkout ')
    expect(store.state.documentName).toBe('Checkout')
    expect(store.hasUnsavedChanges()).toBe(true)
  })

  test('leaves the document saved when the name stays the same or is blank', () => {
    storedDocument().renameDocument(' Untitled ')
    store.renameDocument('   ')
    expect(store.state.documentName).toBe('Untitled')
    expect(store.hasUnsavedChanges()).toBe(false)
  })

  test('keeps a read-only document as it is', () => {
    storedDocument().setReadOnly(true)
    store.renameDocument('Other')
    expect(store.state.documentName).toBe('Untitled')
    expect(store.hasUnsavedChanges()).toBe(false)
  })

  test('shows a new name for a file without calling it unsaved', () => {
    store = createEditorStore(new SceneGraph())
    store.markDocumentSaved()
    store.renameDocument('Checkout')
    expect(store.state.documentName).toBe('Checkout')
    expect(store.hasUnsavedChanges()).toBe(false)
  })
})

describe('opening a document', () => {
  test('opens a stored document saved', () => {
    expect(storedDocument().hasUnsavedChanges()).toBe(false)
  })

  // #2441: opening makes the extra copies the document's own, which its file lacks until saved.
  test('counts the library copies a 0.17 file held twice as a change to save', async () => {
    await initCodec()
    const saved = await exportFigFile(libraryResourcesPastedTwice())
    store = createEditorStore(await parseFigFile(saved.slice().buffer))
    store.setStorageDocumentSource(CLOUD, 'Nuxt UI v4')
    expect(store.hasUnsavedChanges()).toBe(true)
  })
})

describe('a document a keeper keeps', () => {
  function keptDocument(keep: (file: File) => Promise<void>) {
    store = createEditorStore(new SceneGraph())
    store.setDocumentSource('design.fig', 'fig')
    store.setKeptDocumentSource({ keep })
    store.markDocumentChanged()
    return store
  }

  test('saves in place, handing the keeper the file, and counts once it answers', async () => {
    const received = createDeferred<File>()
    const answer = createDeferred<undefined>()
    keptDocument((file) => {
      received.resolve(file)
      return answer.promise
    })
    expect(store.hasWritableSource()).toBe(true)
    const saving = store.saveFigFile()
    const file = await received.promise
    expect(file.name).toBe('design.fig')
    expect(file.size).toBeGreaterThan(0)
    expect(store.hasUnsavedChanges()).toBe(true)
    answer.resolve(undefined)
    expect(await saving).toBe(true)
    expect(store.hasUnsavedChanges()).toBe(false)
  })

  test('stays unsaved when the keeper refuses the file', async () => {
    keptDocument(() => Promise.reject(new Error('Upload failed')))
    await expect(store.saveFigFile()).rejects.toThrow('Upload failed')
    expect(store.hasUnsavedChanges()).toBe(true)
  })

  test('is no longer kept once opened from a file', () => {
    keptDocument(() => Promise.resolve())
    store.setDocumentSource('other.fig', 'fig')
    expect(store.hasWritableSource()).toBe(false)
  })
})

describe('a save to storage that fails', () => {
  test('leaves the file a Save As chose meanwhile as the document’s target', async () => {
    const kept: File[] = []
    store = createEditorStore(new SceneGraph())
    store.setDocumentSource('design.fig', 'fig')
    store.setKeptDocumentSource({
      keep: async (file) => {
        kept.push(file)
      }
    })
    store.markDocumentChanged()

    const reached = createDeferred<undefined>()
    const upload = createDeferred<never>()
    const persist = vi.spyOn(storageSync, 'persistStorageCanvasLocally').mockImplementation(() => {
      reached.resolve(undefined)
      return upload.promise
    })
    const written: Uint8Array[] = []
    const chosen = asDouble<FileSystemFileHandle>({
      kind: 'file',
      name: 'copy.fig',
      getFile: async () => asDouble<File>({ lastModified: 0 }),
      createWritable: async () =>
        new WritableStream<Uint8Array>({ write: (chunk) => void written.push(chunk) })
    })
    const pick = vi.spyOn(saveTargets, 'chooseBrowserFigSaveHandle').mockResolvedValue(chosen)
    try {
      const toStorage = store.saveFigFileToStorage({ providerId: 'cloud', containerId: 'team' })
      await reached.promise
      const savingAs = store.saveFigFileAs()
      upload.reject(new Error('The upload failed'))
      await expect(toStorage).rejects.toThrow('The upload failed')
      expect(await savingAs).toBe(true)
    } finally {
      persist.mockRestore()
      pick.mockRestore()
    }
    expect(store.getDocumentFileHandle()).toBe(chosen)
    expect(store.getStorageBinding()).toBeNull()
    expect(written.length).toBeGreaterThan(0)
    expect(kept).toEqual([])
  })

  test('keeps a rename made while the upload waited, and goes back to the old target', async () => {
    store = createEditorStore(new SceneGraph())
    store.setDocumentSource('design.fig', 'fig')
    store.markDocumentChanged()
    const reached = createDeferred<undefined>()
    const upload = createDeferred<never>()
    const persist = vi.spyOn(storageSync, 'persistStorageCanvasLocally').mockImplementation(() => {
      reached.resolve(undefined)
      return upload.promise
    })
    try {
      const toStorage = store.saveFigFileToStorage({ providerId: 'cloud', containerId: 'team' })
      await reached.promise
      store.renameDocument('Checkout')
      upload.reject(new Error('The upload failed'))
      await expect(toStorage).rejects.toThrow('The upload failed')
    } finally {
      persist.mockRestore()
    }
    expect(store.state.documentName).toBe('Checkout')
    expect(store.getStorageBinding()).toBeNull()
  })
})

describe('saving a document with an unloaded Cover page', () => {
  test('keeps the Cover thumbnail without overwriting it with the active page', async () => {
    await initCodec()
    const source = new SceneGraph()
    const work = source.getPages()[0]
    work.name = 'Work'
    source.createNode('RECTANGLE', work.id, {
      name: 'Work item',
      x: 10,
      y: 10,
      width: 100,
      height: 100
    })
    const cover = source.addPage('Cover')
    source.createNode('FRAME', cover.id, {
      name: 'Cover art',
      x: 50,
      y: 60,
      width: 800,
      height: 400
    })
    const originalBytes = await exportFigFile(source, {
      renderHeadlessThumbnail: true,
      documentName: 'Deck'
    })
    const originalParsed = parseFigBuffer(originalBytes.slice().buffer)
    const originalMeta = readFigArchiveMeta(expectDefined(originalParsed.metaJSON))
    if (!originalMeta.success) throw new Error('Expected valid meta.json')

    const reopened = await parseFigFile(originalBytes.slice().buffer, { populate: 'first-page' })
    const coverPage = expectDefined(reopened.getPages().find((page) => page.name === 'Cover'))
    expect(isFigPagePending(reopened, coverPage.id)).toBe(true)

    const savedBytes = createDeferred<Uint8Array>()
    store = createEditorStore(reopened)
    store.setDocumentSource('deck.fig', 'fig')
    store.setKeptDocumentSource({
      keep: async (file) => {
        savedBytes.resolve(new Uint8Array(await file.arrayBuffer()))
      }
    })
    const workItem = expectDefined(
      [...store.graph.nodes.values()].find((node) => node.name === 'Work item')
    )
    store.graph.updateNode(workItem.id, { name: 'Work item edited' })

    expect(await store.saveFigFile()).toBe(true)
    expect(isFigPagePending(store.graph, coverPage.id)).toBe(true)
    const savedParsed = parseFigBuffer((await savedBytes.promise).slice().buffer)
    const savedMeta = readFigArchiveMeta(expectDefined(savedParsed.metaJSON))
    if (!savedMeta.success) throw new Error('Expected valid saved meta.json')
    expect(savedMeta.output.client_meta).toEqual(originalMeta.output.client_meta)
    expect(savedParsed.thumbnailPNG).toEqual(originalParsed.thumbnailPNG)
  })

  test('yields an animation frame before running synchronous save work', async () => {
    const rafQueue: FrameRequestCallback[] = []
    const originalRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    try {
      let wrote = false
      store = createEditorStore(new SceneGraph())
      store.setDocumentSource('design.fig', 'fig')
      store.setKeptDocumentSource({
        keep: async () => {
          wrote = true
        }
      })
      store.markDocumentChanged()

      const saving = store.saveFigFile()
      await Promise.resolve()
      expect(rafQueue).toHaveLength(1)
      expect(wrote).toBe(false)

      rafQueue[0](0)
      expect(await saving).toBe(true)
      expect(wrote).toBe(true)
    } finally {
      globalThis.requestAnimationFrame = originalRaf
    }
  })
})
