// Dev helper: list an NVS image's namespaces, keys, types and value sizes (never the values).
import { readFileSync } from 'node:fs'
import { parseNvs } from '../src/tools/nvs.js'
const entries = parseNvs(readFileSync(process.argv[2]))
for (const e of entries.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.key.localeCompare(b.key))) {
  const v = e.value
  const shape = Buffer.isBuffer(v) ? `blob ${v.length}B` : typeof v === 'string' ? `str ${v.length}` : `num`
  console.log(`${e.namespace.padEnd(16)} ${e.key.padEnd(16)} 0x${e.type.toString(16).padStart(2, '0')} ${shape}`)
}
