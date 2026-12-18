// Names for the Descriptor TagList's semantic tags, from the standard namespaces
// matter.js ships (ElectricalMeasurementTag, CommonPositionTag, ...).

import * as matter from '@matter/main'
import type { SemanticTag } from '../storage/types.js'

interface Namespace {
  name: string
  tags: Map<number, string>
}

const NAMESPACES = new Map<number, Namespace>()

for (const [key, value] of Object.entries(matter)) {
  if (!/Tag$/.test(key) || typeof value !== 'object' || value === null) continue
  const entries = Object.values(value as Record<string, unknown>) as Array<Record<string, unknown>>
  const first = entries[0]
  if (typeof first?.namespaceId !== 'number' || first.mfgCode !== null) continue
  // "CommonAreaNamespaceTag" -> "Area", "ElectricalMeasurementTag" -> "Electrical Measurement"
  const name = key
    .replace(/(Namespace)?Tag$/, '')
    .replace(/^Common(?=[A-Z])/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
  const tags = new Map<number, string>()
  for (const t of entries) if (typeof t.tag === 'number' && typeof t.label === 'string') tags.set(t.tag, t.label)
  NAMESPACES.set(first.namespaceId, { name, tags })
}

/** A tag with its namespace's and its own name, when they are standard. */
export function describeTag(t: SemanticTag): SemanticTag & { namespace?: string; name?: string } {
  if (t.mfgCode !== undefined) return t // manufacturer namespaces are not known here
  const ns = NAMESPACES.get(t.namespaceId)
  if (!ns) return t
  const name = ns.tags.get(t.tag)
  return name === undefined ? { ...t, namespace: ns.name } : { ...t, namespace: ns.name, name }
}
