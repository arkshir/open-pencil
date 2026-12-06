export type InstanceOverrideField = string

export interface InstanceOverrideState {
  self: Map<InstanceOverrideField, unknown>
  descendants: Map<string, Map<InstanceOverrideField, unknown>>
}

const BINDING_OVERRIDE_PREFIX = 'boundVariables/'

/**
 * The override field that claims a layer's binding of `field`, which keeps that binding, or its
 * absence, through a sync. `boundVariables` alone claims every binding of the layer.
 */
export function bindingOverrideField(field: string): InstanceOverrideField {
  return `${BINDING_OVERRIDE_PREFIX}${field}`
}

/** The binding field an override field claims, or null for an override of anything else. */
export function overriddenBindingField(field: InstanceOverrideField): string | null {
  return field.startsWith(BINDING_OVERRIDE_PREFIX)
    ? field.slice(BINDING_OVERRIDE_PREFIX.length)
    : null
}

function frozenEmptyMap<K, V>(): Map<K, V> {
  const empty = new Map<K, V>()
  Object.defineProperties(empty, {
    set: {
      value: () => {
        throw new TypeError('Cannot mutate shared empty instance override map')
      }
    },
    delete: { value: () => false },
    clear: { value: () => undefined }
  })
  return Object.freeze(empty)
}

const EMPTY_SELF_OVERRIDES = frozenEmptyMap<InstanceOverrideField, unknown>()
const EMPTY_DESCENDANT_OVERRIDES = frozenEmptyMap<string, Map<InstanceOverrideField, unknown>>()

function shareEmptySelf(
  map: Map<InstanceOverrideField, unknown>
): Map<InstanceOverrideField, unknown> {
  return map.size > 0 ? map : EMPTY_SELF_OVERRIDES
}

function shareEmptyDescendants(
  map: Map<string, Map<InstanceOverrideField, unknown>>
): Map<string, Map<InstanceOverrideField, unknown>> {
  return map.size > 0 ? map : EMPTY_DESCENDANT_OVERRIDES
}

function mutableSelf(state: InstanceOverrideState): Map<InstanceOverrideField, unknown> {
  if (state.self === EMPTY_SELF_OVERRIDES) state.self = new Map()
  return state.self
}

function mutableDescendants(
  state: InstanceOverrideState
): Map<string, Map<InstanceOverrideField, unknown>> {
  if (state.descendants === EMPTY_DESCENDANT_OVERRIDES) state.descendants = new Map()
  return state.descendants
}

function isFullOverrideState(
  given: Partial<InstanceOverrideState>
): given is InstanceOverrideState {
  return given.self !== undefined && given.descendants !== undefined
}

/**
 * Build an `InstanceOverrideState` whose empty maps reuse the shared frozen empty singletons,
 * so layers without overrides allocate no `Map` instances of their own (including after `structuredClone`).
 */
export function createInstanceOverrideState(
  given?: Partial<InstanceOverrideState>
): InstanceOverrideState {
  if (!given) return { self: EMPTY_SELF_OVERRIDES, descendants: EMPTY_DESCENDANT_OVERRIDES }
  const self = given.self ? shareEmptySelf(given.self) : EMPTY_SELF_OVERRIDES
  const descendants = given.descendants
    ? shareEmptyDescendants(given.descendants)
    : EMPTY_DESCENDANT_OVERRIDES
  if (isFullOverrideState(given) && given.self === self && given.descendants === descendants) {
    return given
  }
  return { self, descendants }
}

export interface SerializedOverrideValue {
  defined: boolean
  value?: unknown
}

export interface SerializedInstanceOverrideState {
  self: Array<[InstanceOverrideField, SerializedOverrideValue]>
  descendants: Array<[string, Array<[InstanceOverrideField, SerializedOverrideValue]>]>
}

function serializeOverrideValue(value: unknown): SerializedOverrideValue {
  return value === undefined ? { defined: false } : { defined: true, value }
}

function deserializeOverrideValue(value: unknown): { valid: boolean; value: unknown } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { valid: false, value: undefined }
  }
  if (!('defined' in value) || typeof value.defined !== 'boolean') {
    return { valid: false, value: undefined }
  }
  if (value.defined) {
    return 'value' in value
      ? { valid: true, value: value['value'] }
      : { valid: false, value: undefined }
  }
  return { valid: true, value: undefined }
}

function deserializeEntries(value: unknown): Map<InstanceOverrideField, unknown> {
  const result = new Map<InstanceOverrideField, unknown>()
  if (!Array.isArray(value)) return result
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') continue
    const decoded = deserializeOverrideValue(entry[1])
    if (decoded.valid) result.set(entry[0], decoded.value)
  }
  return result
}

export function serializeInstanceOverrideState(
  state: InstanceOverrideState
): SerializedInstanceOverrideState {
  return {
    self: [...state.self].map(([field, value]) => [field, serializeOverrideValue(value)]),
    descendants: [...state.descendants].map(([nodeId, fields]) => [
      nodeId,
      [...fields].map(([field, value]) => [field, serializeOverrideValue(value)])
    ])
  }
}

export function deserializeInstanceOverrideState(state: unknown): InstanceOverrideState {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return createInstanceOverrideState()
  }
  const result = createInstanceOverrideState()
  if ('self' in state) result.self = shareEmptySelf(deserializeEntries(state.self))
  if ('descendants' in state && Array.isArray(state.descendants) && state.descendants.length > 0) {
    for (const entry of state.descendants) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') continue
      mutableDescendants(result).set(entry[0], deserializeEntries(entry[1]))
    }
  }
  return result
}

export function cloneInstanceOverrideState(state: InstanceOverrideState): InstanceOverrideState {
  const self =
    state.self.size > 0
      ? new Map([...state.self].map(([field, value]) => [field, structuredClone(value)]))
      : EMPTY_SELF_OVERRIDES
  const descendants =
    state.descendants.size > 0
      ? new Map(
          [...state.descendants].map(([id, fields]) => [
            id,
            new Map([...fields].map(([field, value]) => [field, structuredClone(value)]))
          ])
        )
      : EMPTY_DESCENDANT_OVERRIDES
  return { self, descendants }
}

export interface InstanceOverrideReferenceMapper {
  node: (id: string) => string
  variable: (id: string) => string
  collection?: (id: string) => string | undefined
  property?: (id: string) => string | undefined
}

const ASSIGNMENT_OVERRIDE_PREFIX = 'componentPropertyAssignments/'

export function assignmentOverrideField(propertyId: string): string {
  return `${ASSIGNMENT_OVERRIDE_PREFIX}${propertyId}`
}

export function overriddenAssignmentId(field: string): string | undefined {
  return field.startsWith(ASSIGNMENT_OVERRIDE_PREFIX)
    ? field.slice(ASSIGNMENT_OVERRIDE_PREFIX.length)
    : undefined
}

const VARIABLE_MODE_FIELD_PREFIX = 'variableModes/'

export function variableModeOverrideField(collectionId: string): InstanceOverrideField {
  return `${VARIABLE_MODE_FIELD_PREFIX}${collectionId}`
}

export function variableModeOverrideCollection(field: InstanceOverrideField): string | undefined {
  return field.startsWith(VARIABLE_MODE_FIELD_PREFIX)
    ? field.slice(VARIABLE_MODE_FIELD_PREFIX.length)
    : undefined
}

/** Remap runtime identities only; ordinary strings and source-format payloads stay opaque. */
export function remapInstanceOverrideState(
  state: InstanceOverrideState,
  references: InstanceOverrideReferenceMapper
): InstanceOverrideState {
  const remapValue = (field: string, value: unknown): unknown => {
    if (typeof value !== 'string') return structuredClone(value)
    if (field === 'componentId' || field === 'sourceComponentId') return references.node(value)
    if (overriddenBindingField(field) !== null) return references.variable(value)
    return value
  }
  const remapField = (field: string): string | undefined => {
    const property = overriddenAssignmentId(field)
    if (property !== undefined && references.property) {
      const mapped = references.property(property)
      return mapped === undefined ? undefined : assignmentOverrideField(mapped)
    }
    const collection = variableModeOverrideCollection(field)
    if (collection === undefined || !references.collection) {
      return field
    }
    const mapped = references.collection(collection)
    return mapped === undefined ? undefined : variableModeOverrideField(mapped)
  }
  const fields = (entries: ReadonlyMap<string, unknown>) =>
    new Map(
      [...entries].flatMap(([field, value]) => {
        const mapped = remapField(field)
        return mapped === undefined ? [] : [[mapped, remapValue(field, value)] as const]
      })
    )
  const self = state.self.size > 0 ? shareEmptySelf(fields(state.self)) : EMPTY_SELF_OVERRIDES
  let descendants: Map<string, Map<InstanceOverrideField, unknown>> = EMPTY_DESCENDANT_OVERRIDES
  if (state.descendants.size > 0) {
    descendants = new Map<string, Map<InstanceOverrideField, unknown>>()
    for (const [id, entries] of state.descendants) {
      const mapped = references.node(id)
      if (descendants.has(mapped)) throw new Error(`Duplicate remapped override target ${mapped}`)
      descendants.set(mapped, fields(entries))
    }
  }
  return { self, descendants }
}

export function remapDescendantOverrideTargets(
  state: InstanceOverrideState,
  mapTarget: (id: string) => string
): InstanceOverrideState {
  if (state.descendants.size === 0) return state
  return createInstanceOverrideState({
    self: state.self,
    descendants: new Map(
      [...state.descendants].map(([target, fields]) => [mapTarget(target), fields])
    )
  })
}

export function getInstanceOverride(
  state: InstanceOverrideState,
  instanceId: string,
  nodeId: string,
  field: InstanceOverrideField
): unknown {
  return nodeId === instanceId ? state.self.get(field) : state.descendants.get(nodeId)?.get(field)
}

/**
 * The component layer a layer of an instance copies: the one its instance recorded for it, as
 * a swapped nested instance keeps, or else the one it was cloned from.
 */
export function copiedComponentLayerId(
  state: InstanceOverrideState,
  instanceId: string,
  node: { id: string; componentId: string | null }
): string | undefined {
  const recorded = getInstanceOverride(state, instanceId, node.id, 'sourceComponentId')
  return typeof recorded === 'string' ? recorded : (node.componentId ?? undefined)
}

export function hasInstanceOverride(
  state: InstanceOverrideState,
  instanceId: string,
  nodeId: string,
  field: InstanceOverrideField
): boolean {
  const fields = nodeId === instanceId ? state.self : state.descendants.get(nodeId)
  return fields?.has(field) ?? false
}

export function setInstanceOverride(
  state: InstanceOverrideState,
  instanceId: string,
  nodeId: string,
  field: InstanceOverrideField,
  value: unknown = true
): void {
  if (nodeId === instanceId) {
    mutableSelf(state).set(field, value)
    return
  }
  const descendants = mutableDescendants(state)
  const fields = descendants.get(nodeId) ?? new Map<string, unknown>()
  fields.set(field, value)
  descendants.set(nodeId, fields)
}

export function setSelfOverrides(
  state: InstanceOverrideState,
  fields: Map<InstanceOverrideField, unknown>
): void {
  state.self = shareEmptySelf(fields)
}

export function deleteDescendantOverrides(state: InstanceOverrideState, nodeId: string): boolean {
  if (state.descendants === EMPTY_DESCENDANT_OVERRIDES) return false
  const deleted = state.descendants.delete(nodeId)
  if (deleted) state.descendants = shareEmptyDescendants(state.descendants)
  return deleted
}

export function setDescendantOverrides(
  state: InstanceOverrideState,
  nodeId: string,
  fields: Map<InstanceOverrideField, unknown>
): void {
  if (fields.size === 0) {
    deleteDescendantOverrides(state, nodeId)
    return
  }
  mutableDescendants(state).set(nodeId, fields)
}

export function deleteInstanceOverride(
  state: InstanceOverrideState,
  instanceId: string,
  nodeId: string,
  field: InstanceOverrideField
): boolean {
  const fields = nodeId === instanceId ? state.self : state.descendants.get(nodeId)
  if (!fields || fields === EMPTY_SELF_OVERRIDES || !fields.delete(field)) return false
  if (nodeId === instanceId) {
    state.self = shareEmptySelf(state.self)
  } else if (fields.size === 0) {
    deleteDescendantOverrides(state, nodeId)
  }
  return true
}

export function clearInstanceOverrides(state: InstanceOverrideState): void {
  state.self = EMPTY_SELF_OVERRIDES
  state.descendants = EMPTY_DESCENDANT_OVERRIDES
}

export function forEachInstanceOverride(
  state: InstanceOverrideState,
  callback: (nodeId: string, field: InstanceOverrideField, value: unknown) => void
): void {
  for (const [field, value] of state.self) callback('', field, value)
  for (const [nodeId, fields] of state.descendants) {
    for (const [field, value] of fields) callback(nodeId, field, value)
  }
}
