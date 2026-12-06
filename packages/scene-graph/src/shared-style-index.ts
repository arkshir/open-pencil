import type { SceneNode, SharedStyleType } from './types'

type NodeMap = ReadonlyMap<string, SceneNode>

const INDEX_KEYS: ReadonlySet<string> = new Set(['source', 'sharedStyleType'])

function restyles(changes: Partial<SceneNode>): boolean {
  for (const key of INDEX_KEYS) {
    if (key in changes) {
      return true
    }
  }
  return false
}

function styleKey(node: SceneNode): string | null {
  return node.sharedStyleType && node.source.id ? node.source.id : null
}

export class SharedStyleIndex {
  private readonly nodeIdsByStyleId = new Map<string, Set<string>>()
  private readonly styleNodeIds = new Set<string>()
  private indexed: NodeMap | null = null

  constructor(private readonly nodes: () => NodeMap) {}

  styleNode(styleId: string, type: SharedStyleType): SceneNode | undefined {
    if (!styleId) {
      return undefined
    }
    const nodes = this.current()
    for (const id of this.nodeIdsByStyleId.get(styleId) ?? []) {
      const node = nodes.get(id)
      if (node?.sharedStyleType === type && node.source.id === styleId) {
        return node
      }
    }
    return undefined
  }

  /** Shared style nodes keyed by their non-empty `source.id`. */
  *allStyleNodes(): IterableIterator<[string, SceneNode]> {
    const nodes = this.current()
    for (const id of this.styleNodeIds) {
      const node = nodes.get(id)
      if (node && node.sharedStyleType !== null && node.source.id) {
        yield [node.source.id, node]
      }
    }
  }

  added(node: SceneNode): void {
    if (this.indexed) {
      this.add(node)
    }
  }

  removed(node: SceneNode): void {
    if (this.indexed) {
      this.remove(node)
    }
  }

  willChange(node: SceneNode, changes: Partial<SceneNode>): boolean {
    const restyled = restyles(changes)
    if (restyled) {
      this.removed(node)
    }
    return restyled
  }

  didChange(node: SceneNode, restyled: boolean): void {
    if (restyled) {
      this.added(node)
    }
  }

  invalidate(): void {
    this.indexed = null
  }

  /**
   * Seed this index from `other` for a read-only overlay graph whose shared style layers are
   * unchanged, avoiding a full-graph scan over the overlay's node map.
   */
  seedFrom(other: SharedStyleIndex): void {
    other.current()
    this.nodeIdsByStyleId.clear()
    this.styleNodeIds.clear()
    for (const [key, ids] of other.nodeIdsByStyleId) {
      this.nodeIdsByStyleId.set(key, new Set(ids))
    }
    for (const id of other.styleNodeIds) {
      this.styleNodeIds.add(id)
    }
    this.indexed = this.nodes()
  }

  private current(): NodeMap {
    const nodes = this.nodes()
    if (this.indexed !== nodes) {
      this.nodeIdsByStyleId.clear()
      this.styleNodeIds.clear()
      for (const node of nodes.values()) {
        this.add(node)
      }
      this.indexed = nodes
    }
    return nodes
  }

  private add(node: SceneNode): void {
    const key = styleKey(node)
    if (!key) {
      return
    }
    this.styleNodeIds.add(node.id)
    let ids = this.nodeIdsByStyleId.get(key)
    if (!ids) {
      ids = new Set()
      this.nodeIdsByStyleId.set(key, ids)
    }
    ids.add(node.id)
  }

  private remove(node: SceneNode): void {
    const key = styleKey(node)
    if (!key) {
      return
    }
    this.styleNodeIds.delete(node.id)
    const ids = this.nodeIdsByStyleId.get(key)
    if (!ids) {
      return
    }
    ids.delete(node.id)
    if (ids.size === 0) {
      this.nodeIdsByStyleId.delete(key)
    }
  }
}
