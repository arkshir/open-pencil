import { describe, expect, setDefaultTimeout, test } from 'bun:test'

import { open } from '#core-tests/helpers/fig/archive'
import {
  buttonSetFixture,
  exportBothWays,
  fixtureBytes,
  guidKey,
  layerNamed,
  pageNamed,
  recordsOf,
  shapeOf
} from '#core-tests/helpers/fig/patch'
import { isEqual } from 'es-toolkit/predicate'

import {
  exportFigFile,
  isFigPagePending,
  populateAllFigPages,
  populateFigPage
} from '@open-pencil/core/io/formats/fig'
import type { NodeChange } from '@open-pencil/kiwi/fig/codec'
import { SceneGraph } from '@open-pencil/scene-graph'
import { createComponentPropertyId } from '@open-pencil/scene-graph/components'
import { cloneNodeProps } from '@open-pencil/scene-graph/copy'
import { createSticky } from '@open-pencil/scene-graph/generated'
import { expectDefined } from '@open-pencil/test-support/assert'

import {
  hasPendingReaderPages,
  populateFigInternalPages
} from '#core/kiwi/fig/session/document-state'

setDefaultTimeout(60_000)

describe('writing an edited document into its archive', () => {
  test('rewrites only the record an edit changed', async () => {
    const { bytes, patched } = await exportBothWays((graph) =>
      graph.updateNode(layerNamed(graph, 'B').id, { name: 'B renamed' })
    )
    const before = recordsOf(bytes)
    const after = recordsOf(patched)
    expect([...after.keys()].toSorted()).toEqual([...before.keys()].toSorted())
    const changed = [...after].filter(([guid, record]) => !isEqual(before.get(guid), record))
    expect(changed.map(([, record]) => record.name)).toEqual(['B renamed'])
  })

  test('writes a dash an edit sets on a stroke, as the stroke panel does', async () => {
    const { patched } = await exportBothWays((graph) => {
      const layer = layerNamed(graph, 'A')
      graph.updateNode(layer.id, {
        strokes: [
          {
            type: 'SOLID',
            color: { r: 0, g: 0, b: 1, a: 1 },
            opacity: 1,
            visible: true,
            weight: 2,
            align: 'INSIDE',
            dashPattern: [6, 4]
          }
        ]
      })
    })
    const reopened = layerNamed(await open(patched), 'A')
    expect(reopened.dashPattern).toEqual([6, 4])
    expect(reopened.strokes[0]?.dashPattern).toEqual([6, 4])
  })

  test('still rewrites only the edited record once every page is loaded', async () => {
    const bytes = await fixtureBytes()
    const graph = await open(bytes)
    // Loading the last page releases the decoded reader; the archive keeps serving saves.
    populateAllFigPages(graph)
    populateFigInternalPages(graph)
    expect(hasPendingReaderPages(graph)).toBe(false)
    graph.updateNode(layerNamed(graph, 'B').id, { name: 'B renamed' })
    const before = recordsOf(bytes)
    const after = recordsOf(await exportFigFile(graph))
    const changed = [...after].filter(([guid, record]) => !isEqual(before.get(guid), record))
    expect(changed.map(([, record]) => record.name)).toEqual(['B renamed'])
  })

  const edits: Array<[string, (graph: SceneGraph) => void]> = [
    ['moving a layer', (graph) => graph.updateNode(layerNamed(graph, 'A').id, { x: 120, y: 90 })],
    [
      'adding a layer between siblings',
      (graph) => {
        const frame = layerNamed(graph, 'Frame')
        const added = graph.createNode('RECTANGLE', frame.id, { name: 'New', width: 5, height: 5 })
        graph.insertChildAt(added.id, frame.id, 1)
      }
    ],
    ['deleting a frame and its layers', (graph) => graph.deleteNode(layerNamed(graph, 'Frame').id)],
    [
      'moving a layer out of a frame it then deletes',
      (graph) => {
        const page = pageNamed(graph, graph.getPages()[0].name)
        graph.reparentNode(layerNamed(graph, 'C').id, page.id)
        graph.deleteNode(layerNamed(graph, 'Frame').id)
      }
    ],
    [
      'reordering siblings',
      (graph) => graph.insertChildAt(layerNamed(graph, 'C').id, layerNamed(graph, 'Frame').id, 0)
    ],
    [
      'copying a layer with its source GUID, as a paste does',
      (graph) => {
        const dot = layerNamed(graph, 'Dot')
        graph.createNode(dot.type, graph.getPages()[0].id, {
          ...cloneNodeProps(dot, null),
          name: 'Dot copy',
          x: 400
        })
      }
    ],
    [
      'editing a component whose instances are on a page not loaded yet',
      (graph) => {
        populateFigPage(graph, pageNamed(graph, 'Library').id)
        graph.updateNode(layerNamed(graph, 'Body').id, { height: 60 })
        graph.updateNode(layerNamed(graph, 'Card').id, { height: 60 })
      }
    ],
    [
      'overriding a layer inside an instance',
      (graph) => {
        const used = pageNamed(graph, 'Used')
        populateFigPage(graph, used.id)
        const [instance] = graph.getChildren(used.id)
        const [body] = graph.getChildren(instance.id)
        graph.updateNode(body.id, { opacity: 0.5, name: 'Body override' })
      }
    ],
    [
      'deleting a layer of a component whose instances are on a page not loaded yet',
      (graph) => {
        const library = pageNamed(graph, 'Library')
        populateFigPage(graph, library.id)
        const [body] = graph.getChildren(layerNamed(graph, 'Card').id)
        graph.deleteNode(body.id)
      }
    ],
    ['adding a page', (graph) => graph.addPage('Added')]
  ]
  for (const [name, edit] of edits) {
    test(`reopens as the full export does after ${name}`, async () => {
      const { patched, full } = await exportBothWays(edit)
      expect(await shapeOf(patched)).toEqual(await shapeOf(full))
    })
  }

  test("keeps the document's plugin data an edit sets on it", async () => {
    const { patched } = await exportBothWays((graph) => {
      const root = expectDefined(graph.getNode(graph.rootId))
      graph.updateNode(root.id, {
        pluginData: [...root.pluginData, { pluginId: 'probe', key: 'note', value: 'kept' }]
      })
    })
    const reopened = await open(patched)
    expect(reopened.getNode(reopened.rootId)?.pluginData).toContainEqual({
      pluginId: 'probe',
      key: 'note',
      value: 'kept'
    })
  })

  test('keeps a change to the libraries the document enables', async () => {
    const binding = { libraryId: 'ds', revisionId: 'two', enabled: true }
    const { patched } = await exportBothWays((graph) => {
      graph.enabledLibraries.set('ds', binding)
    })
    const reopened = await open(patched)
    expect(reopened.enabledLibraries.get('ds')).toEqual(binding)
  })

  test('keeps every archive record its own when a new variable takes an ID it uses', async () => {
    const bytes = await fixtureBytes()
    const graph = await open(bytes)
    // A new ID that happens to equal a layer's record on a page not loaded yet: the record must
    // stay the layer's.
    const variableGuid = [...recordsOf(bytes)].find(([, record]) => record.name === 'Branded')?.[0]
    if (!variableGuid) throw new Error('Expected the Branded layer record')
    const [collection] = graph.variableCollections.values()
    const [existing] = graph.variables.values()
    graph.addVariable({ ...structuredClone(existing), id: variableGuid, name: 'added' })
    collection.variableIds.push(variableGuid)
    const patched = await exportFigFile(graph)
    const before = recordsOf(bytes)
    const after = recordsOf(patched)
    for (const [guid, record] of before) {
      expect(after.get(guid)?.type).toBe(record.type)
      expect(after.get(guid)?.name).toBe(record.name)
    }
    const added = [...after.values()].filter((record) => !before.has(guidKey(record)))
    expect(added.map((record) => record.name)).toEqual(['added'])
  })

  test('writes a layer into its own record when something cleared its source id', async () => {
    const bytes = await fixtureBytes()
    const graph = await open(bytes)
    // A room's copy of a layer carries no source metadata; the layer's ID still names its record.
    const page = graph.getPages()[0]
    for (const node of [page, ...graph.getChildren(page.id)])
      graph.updateNode(node.id, { source: { ...structuredClone(node.source), id: '' } })
    const patched = await exportFigFile(graph)
    const before = recordsOf(bytes)
    const after = recordsOf(patched)
    expect([...after.keys()].toSorted()).toEqual([...before.keys()].toSorted())
    for (const [guid, record] of before)
      expect(after.get(guid)?.parentIndex).toEqual(record.parentIndex)
  })

  test('rewrites instances on unopened pages when their component loses a layer', async () => {
    const bytes = await fixtureBytes()
    const graph = await open(bytes)
    populateFigPage(graph, pageNamed(graph, 'Library').id)
    const [body] = graph.getChildren(layerNamed(graph, 'Card').id)
    graph.deleteNode(body.id)
    const before = recordsOf(bytes)
    const after = recordsOf(await exportFigFile(graph))
    const [bodyGuid, bodyRecord] = expectDefined(
      [...before].find(([, record]) => record.name === 'Body')
    )
    const instances = (records: Map<string, NodeChange>) =>
      [...records.values()].filter((record) => record.type === 'INSTANCE')
    // Instances address the component's layer by its GUID in their derived geometry.
    const addressesBody = (record: NodeChange) =>
      JSON.stringify(record).includes(JSON.stringify(bodyRecord.guid))
    expect(instances(before).every(addressesBody)).toBe(true)
    expect(after.has(bodyGuid)).toBe(false)
    expect(instances(after)).toHaveLength(2)
    expect(instances(after).some(addressesBody)).toBe(false)
  })

  test('a visual-only edit on a component descendant patches only that layer without loading unopened pages', async () => {
    const bytes = await fixtureBytes()
    const graph = await open(bytes)
    populateFigPage(graph, pageNamed(graph, 'Library').id)
    expect(hasPendingReaderPages(graph)).toBe(true)

    const [body] = graph.getChildren(layerNamed(graph, 'Card').id)
    graph.updateNode(body.id, { opacity: 0.75 })

    const before = recordsOf(bytes)
    const exported = await exportFigFile(graph)
    const after = recordsOf(exported)
    // Unopened pages using Card were not hydrated and instances were left untouched in the archive.
    expect(hasPendingReaderPages(graph)).toBe(true)
    const changed = [...after].filter(([guid, record]) => !isEqual(before.get(guid), record))
    expect(changed.map(([, record]) => record.name)).toEqual(['Body'])
    expect(changed[0]?.[1].opacity).toBeCloseTo(0.75)

    // Reopening inherits the descendant's new opacity into every instance copy.
    const reopened = await open(exported)
    populateAllFigPages(reopened)
    const instances = [...reopened.nodes.values()].filter((node) => node.type === 'INSTANCE')
    expect(instances).toHaveLength(2)
    for (const instance of instances) {
      const [copy] = reopened.getChildren(instance.id)
      expect(copy.opacity).toBeCloseTo(0.75)
    }
  })

  test('a root visual edit on a component rewrites instances on unopened pages so reopening keeps it', async () => {
    const bytes = await fixtureBytes()
    const graph = await open(bytes)
    populateFigPage(graph, pageNamed(graph, 'Library').id)
    expect(hasPendingReaderPages(graph)).toBe(true)

    const card = layerNamed(graph, 'Card')
    graph.updateNode(card.id, { opacity: 0.75 })

    const exported = await exportFigFile(graph)
    const reopened = await open(exported)
    populateAllFigPages(reopened)
    const instances = [...reopened.nodes.values()].filter((node) => node.type === 'INSTANCE')
    expect(instances).toHaveLength(2)
    for (const instance of instances) {
      expect(instance.opacity).toBeCloseTo(0.75)
    }
  })

  test('a description-only edit on a component root patches only the component without loading unopened pages', async () => {
    const bytes = await fixtureBytes()
    const graph = await open(bytes)
    populateFigPage(graph, pageNamed(graph, 'Library').id)
    expect(hasPendingReaderPages(graph)).toBe(true)

    const card = layerNamed(graph, 'Card')
    graph.updateNode(card.id, { symbolDescription: 'Updated card' })

    const before = recordsOf(bytes)
    const exported = await exportFigFile(graph)
    const after = recordsOf(exported)
    expect(hasPendingReaderPages(graph)).toBe(true)
    const changed = [...after].filter(([guid, record]) => !isEqual(before.get(guid), record))
    expect(changed.map(([, record]) => record.name)).toEqual(['Card'])
    expect(changed[0]?.[1].symbolDescription).toBe('Updated card')

    const reopened = await open(exported)
    populateAllFigPages(reopened)
    expect(layerNamed(reopened, 'Card').symbolDescription).toBe('Updated card')
  })

  test('a visual edit on a nested instance inside a component hydrates unopened pages and updates outer instances', async () => {
    const source = new SceneGraph()
    const library = source.getPages()[0]
    library.name = 'Library'
    const inner = source.createNode('COMPONENT', library.id, {
      name: 'Inner',
      width: 40,
      height: 40
    })
    source.createNode('RECTANGLE', inner.id, { name: 'Dot', width: 20, height: 20 })
    const outer = source.createNode('COMPONENT', library.id, {
      name: 'Outer',
      width: 120,
      height: 80
    })
    expectDefined(
      source.createInstance(inner.id, outer.id, { name: 'Nested', opacity: 0.5 }),
      'nested instance'
    )
    const used = source.addPage('Used')
    expectDefined(
      source.createInstance(outer.id, used.id, { name: 'Outer inst' }),
      'outer instance'
    )
    const initial = await exportFigFile(source)

    const graph = await open(initial)
    expect(hasPendingReaderPages(graph)).toBe(true)
    const reopenedNested = layerNamed(graph, 'Nested')
    expect(reopenedNested.opacity).toBeCloseTo(0.5)
    graph.updateNode(reopenedNested.id, { opacity: 0.25 })

    const saved = await exportFigFile(graph)
    expect(hasPendingReaderPages(graph)).toBe(false)
    const reopened = await open(saved)
    populateAllFigPages(reopened)
    const outerInst = layerNamed(reopened, 'Outer inst')
    const [copiedNested] = reopened.getChildren(outerInst.id)
    expect(copiedNested.opacity).toBeCloseTo(0.25)
  })

  test('a visual edit on a nested generated frame inside a component hydrates unopened pages and updates instances', async () => {
    const source = new SceneGraph()
    const library = source.getPages()[0]
    library.name = 'Library'
    const board = source.createNode('COMPONENT', library.id, {
      name: 'Board',
      width: 240,
      height: 240
    })
    const sticky = createSticky(source, board.id, { text: 'Note' })
    source.updateNode(sticky.id, { name: 'Note' })
    const used = source.addPage('Used')
    expectDefined(
      source.createInstance(board.id, used.id, { name: 'Board inst' }),
      'board instance'
    )
    const initial = await exportFigFile(source)

    const graph = await open(initial)
    expect(hasPendingReaderPages(graph)).toBe(true)
    const note = layerNamed(graph, 'Note')
    graph.updateNode(note.id, { opacity: 0.5 })

    const saved = await exportFigFile(graph)
    expect(hasPendingReaderPages(graph)).toBe(false)
    const reopened = await open(saved)
    populateAllFigPages(reopened)
    const boardInst = layerNamed(reopened, 'Board inst')
    const [copiedNote] = reopened.getChildren(boardInst.id)
    expect(copiedNote.opacity).toBeCloseTo(0.5)
  })

  test('editing a component set hydrates unopened pages holding instances of its variants', async () => {
    const { graph: source, variant } = buttonSetFixture()
    const used = source.addPage('Used')
    expectDefined(
      source.createInstance(variant.id, used.id, { name: 'Button inst' }),
      'variant instance'
    )
    const initial = await exportFigFile(source)

    const graph = await open(initial)
    expect(hasPendingReaderPages(graph)).toBe(true)
    const reopenedSet = layerNamed(graph, 'Buttons')
    graph.updateNode(reopenedSet.id, {
      componentPropertyDefinitions: [
        ...reopenedSet.componentPropertyDefinitions,
        {
          id: createComponentPropertyId(),
          name: 'Show icon',
          type: 'BOOLEAN',
          defaultValue: 'true'
        }
      ]
    })

    const saved = await exportFigFile(graph)
    expect(hasPendingReaderPages(graph)).toBe(false)
    const reopened = await open(saved)
    populateAllFigPages(reopened)
    expect(layerNamed(reopened, 'Buttons').componentPropertyDefinitions).toContainEqual(
      expect.objectContaining({ name: 'Show icon', type: 'BOOLEAN', defaultValue: 'true' })
    )
    expect(layerNamed(reopened, 'Button inst').type).toBe('INSTANCE')
  })

  test('a description-only edit on a component set patches only the set without rewriting variants or instances', async () => {
    const { graph: source, library, variant } = buttonSetFixture()
    expectDefined(
      source.createInstance(variant.id, library.id, { name: 'Loaded inst', x: 300 }),
      'loaded variant instance'
    )
    const used = source.addPage('Used')
    expectDefined(
      source.createInstance(variant.id, used.id, { name: 'Unloaded inst' }),
      'unloaded variant instance'
    )
    const initial = await exportFigFile(source)

    const graph = await open(initial)
    expect(hasPendingReaderPages(graph)).toBe(true)
    graph.updateNode(layerNamed(graph, 'Buttons').id, { symbolDescription: 'Primary button set' })

    const before = recordsOf(initial)
    const saved = await exportFigFile(graph)
    const after = recordsOf(saved)
    expect(hasPendingReaderPages(graph)).toBe(true)
    const changed = [...after].filter(([guid, record]) => !isEqual(before.get(guid), record))
    expect(changed.map(([, record]) => record.name)).toEqual(['Buttons'])
    expect(changed[0]?.[1].symbolDescription).toBe('Primary button set')
  })

  test('a fills-only edit on a component descendant patches only that layer without loading unopened pages or rewriting untouched instances', async () => {
    const source = new SceneGraph()
    const library = source.getPages()[0]
    library.name = 'Library'
    const collection = source.createCollection('Tokens')
    source.createVariable('accent', 'COLOR', collection.id, {
      r: 0,
      g: 0.8,
      b: 0.2,
      a: 1
    })
    const card = source.createNode('COMPONENT', library.id, {
      name: 'Card',
      width: 100,
      height: 40
    })
    source.createNode('RECTANGLE', card.id, {
      name: 'Body',
      width: 100,
      height: 40,
      fills: [
        { type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true },
        { type: 'SOLID', color: { r: 0, g: 0, b: 1, a: 1 }, opacity: 0.5, visible: true }
      ]
    })
    expectDefined(source.createInstance(card.id, library.id, { name: 'Plain inst', x: 140 }))
    expectDefined(source.createInstance(card.id, library.id, { name: 'Session bound', x: 280 }))
    const used = source.addPage('Used')
    expectDefined(source.createInstance(card.id, used.id, { name: 'Unloaded inst' }))
    const initial = await exportFigFile(source)

    const graph = await open(initial)
    expect(hasPendingReaderPages(graph)).toBe(true)
    const accentVar = expectDefined(
      [...graph.variables.values()].find((variable) => variable.name === 'accent')
    )
    const [sessionBoundBody] = graph.getChildren(layerNamed(graph, 'Session bound').id)
    graph.bindVariable(sessionBoundBody.id, 'fills/0/color', accentVar.id)

    const body = layerNamed(graph, 'Body')
    const nextFills = [
      { type: 'SOLID' as const, color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true },
      { type: 'SOLID' as const, color: { r: 0, g: 1, b: 1, a: 1 }, opacity: 0.75, visible: true }
    ]
    graph.updateNode(body.id, { fills: nextFills })
    graph.syncInstances(layerNamed(graph, 'Card').id)

    const before = recordsOf(initial)
    const saved = await exportFigFile(graph)
    const after = recordsOf(saved)
    // Unopened page was not hydrated, Plain inst was not rewritten, and Session bound was updated.
    expect(hasPendingReaderPages(graph)).toBe(true)
    const changed = [...after]
      .filter(([guid, record]) => !isEqual(before.get(guid), record))
      .map(([, record]) => record.name)
      .toSorted()
    expect(changed).toEqual(['Body', 'Session bound'])

    const reopened = await open(saved)
    populateAllFigPages(reopened)
    for (const name of ['Plain inst', 'Unloaded inst']) {
      const [copy] = reopened.getChildren(layerNamed(reopened, name).id)
      expect(copy.fills[1]?.color).toEqual({ r: 0, g: 1, b: 1, a: 1 })
    }
    const [boundCopy] = reopened.getChildren(layerNamed(reopened, 'Session bound').id)
    expect(boundCopy.fills[1]?.color).toEqual({ r: 0, g: 1, b: 1, a: 1 })
    expect(boundCopy.boundVariables['fills/0/color']).toBeDefined()
  })

  test('reverting a non-neutral edit on a component descendant still hydrates unopened pages when source.editedFields records it', async () => {
    const bytes = await fixtureBytes()
    const graph = await open(bytes)
    populateFigPage(graph, pageNamed(graph, 'Library').id)
    expect(hasPendingReaderPages(graph)).toBe(true)

    const [body] = graph.getChildren(layerNamed(graph, 'Card').id)
    const originalWidth = body.width
    graph.updateNode(body.id, { width: originalWidth + 20 })
    graph.updateNode(body.id, { width: originalWidth })
    expect(body.source.editedFields).toContain('width')

    const usedPage = pageNamed(graph, 'Used')
    const boundPage = pageNamed(graph, 'Bound')
    expect(isFigPagePending(graph, usedPage.id)).toBe(true)

    await exportFigFile(graph)
    expect(isFigPagePending(graph, usedPage.id)).toBe(false)
    expect(isFigPagePending(graph, boundPage.id)).toBe(true)
  })
})
