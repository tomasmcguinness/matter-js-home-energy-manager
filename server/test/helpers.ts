import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach } from 'vitest'
import { createStorage, type Storage } from '../src/storage/index.js'
import { dayStart, setClock } from '../src/util/time.js'

const dirs: string[] = []

afterEach(async () => {
  setClock(() => Math.floor(Date.now() / 1000))
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

export async function tmpDir(): Promise<string> {
  const d = await mkdtemp(path.join(os.tmpdir(), 'hems-test-'))
  dirs.push(d)
  return d
}

export async function tmpStorage(): Promise<{ storage: Storage; dir: string }> {
  const dir = await tmpDir()
  return { storage: createStorage({ driver: 'json', dataDir: dir }), dir }
}

/** Unix seconds for a local date + hour:minute. */
export const at = (date: string, h = 0, m = 0) => dayStart(date) + h * 3600 + m * 60

/** Freeze "now" at a local date/time. */
export function freezeAt(date: string, h = 12, m = 0): void {
  const t = at(date, h, m)
  setClock(() => t)
}
