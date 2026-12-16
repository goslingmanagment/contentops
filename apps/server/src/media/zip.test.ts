import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Db, toWorkRow } from '@contentops/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readZipToc } from '../intake/zip-toc'
import type { MediaEnv } from './pipeline'
import { BlobStore } from './storage'
import { exportHandler } from './work/export'
import { writeZip } from './zip'

vi.mock(import('node:fs'), async (importOriginal) => {
  const fs = await importOriginal()
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) }
})

let dir: string
let target: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'contentops-zip-'))
  target = join(dir, 'issue.zip')
  vi.mocked(createWriteStream).mockClear()
  return () => rm(dir, { recursive: true, force: true })
})

it('exports two unmodified masters into a new receipt directory', async () => {
  const store = new BlobStore({ dataRoot: dir, derivedRoot: dir, tmpRoot: dir })
  await mkdir(store.stagingDir)
  // No registered blobs: locateInput reads the staged files without a database.
  const db = { execute: async () => ({ rows: [] }) } as unknown as Db
  const files = []
  for (const [position, bytes] of [Buffer.alloc((1 << 20) + 1), Buffer.from('pic')].entries()) {
    const master = createHash('sha256').update(bytes).digest()
    await writeFile(join(store.stagingDir, master.toString('hex')), bytes)
    files.push({
      position,
      name: `кадр-${position}.jpg`,
      file: { master, byte_size: String(bytes.length), duration_ms: null },
      supply: { kind: 'master' },
    })
  }
  const plan = { receiptId: 'fresh', modelCode: 'test', zipName: 'issue.zip', files }
  const result = await exportHandler({ db, store } as MediaEnv)({
    work: toWorkRow({ model_id: 'test', checkpoint: { plan } }),
    db,
    signal: new AbortController().signal,
    checkpoint: async () => {},
  })

  const receipt = join(store.exportsDir, plan.receiptId)
  expect(await readdir(receipt)).toEqual([plan.zipName])
  const zip = await readFile(join(receipt, plan.zipName))
  expect(result?.report).toMatchObject({ files: 2, size_bytes: zip.length })
  const entries = await readZipToc(
    zip.length,
    async (start, n) => zip.subarray(start, start + n),
    'UTC',
  )
  expect(entries).toMatchObject([
    { name: 'кадр-0.jpg', size: (1 << 20) + 1 },
    { name: 'кадр-1.jpg', size: 3 },
  ])
})

describe('writeZip', () => {
  it('rejects an open error during the first CRC and can write again', async () => {
    const member = { name: 'data', path: join(dir, 'data') }
    await writeFile(member.path, Buffer.alloc(1 << 20))
    await expect(writeZip(join(dir, 'missing', 'issue.zip'), [member])).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await writeZip(target, [member])
    expect(await readdir(dir)).toContain('issue.zip')
  })

  it('cleans up an interrupted open when the input is missing', async () => {
    await expect(
      writeZip(target, [{ name: 'data', path: join(dir, 'missing') }]),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await readdir(dir)).toEqual([])
  })

  it('checks for cancellation before opening the output', async () => {
    const signal = AbortSignal.abort()
    await expect(writeZip(target, [], signal)).rejects.toBe(signal.reason)
    expect(createWriteStream).not.toHaveBeenCalled()
  })

  it.each(['ENOSPC', 'abort'])(
    'closes and removes the partial file on %s during drain',
    async (failure) => {
      await writeFile(target, 'previous')
      const out = createWriteStream(`${target}.partial`, { highWaterMark: 1 })
      await once(out, 'open')
      // Hold the end record in a full buffer so drain cannot win the race.
      out.cork()
      vi.mocked(createWriteStream).mockReturnValueOnce(out)
      const controller = new AbortController()
      const writing = writeZip(target, [], controller.signal)
      expect(out.writableNeedDrain).toBe(true)
      if (failure === 'abort') {
        controller.abort()
        await expect(writing).rejects.toMatchObject({ name: 'AbortError' })
      } else {
        const error = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        out.destroy(error)
        await expect(writing).rejects.toBe(error)
      }
      expect(out.closed).toBe(true)
      expect(await readdir(dir)).toEqual(['issue.zip'])
      expect(await readFile(target, 'utf8')).toBe('previous')
    },
  )
})
