import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { InboxGroupSchema, needsOwnAccept } from '@contentops/contracts/domain/inbox'
import { SYSTEM_ACTOR, withActorTx } from '@contentops/db'
import { type HubClient, parseHubOrderList } from '@contentops/hub'
import { recordingRetry } from '@contentops/sources/testing'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { handleSql } from '../catalog/ids'
import type { Actor } from '../context'
import { inProduction, readHubOrders } from '../hub-orders/view'
import { readOrders } from '../hub-orders/work'
import { createLogger } from '../logger'
import type { BlobStore } from '../media/storage'
import { registerBlob } from '../media/storage-ops'
import { tempStore } from '../media/testing'
import { buildServer } from '../server'
import { addPerson, call, newKey, signIn } from '../testing/server'
import { acceptGroup } from './accept'
import { draftZipExport } from './draft-files'
import { fetchHandler } from './fetch'
import { suggestOrders } from './order-suggest'
import { scanHandler } from './scan'
import { sweepStaging } from './staging'
import { drain, type IntakeHarness, intakeHarness, LORA_ROOT, runWork, setSwitch } from './testing'

/**
 * The byte chain and the accept transaction (SPEC §6.1, §4.1, schema §5, §9.3, §9.4) on fake
 * sources. The media works themselves are tested with real tools in `*.media.test.ts`; here a
 * draft's master is what `derive_image` / `encode_master` would leave: the staged bytes
 * registered as a blob and verified.
 */

let h: IntakeHarness
let store: BlobStore
/** Orders recorded in Hub after its last read: what the agent key finds by code. */
const fresh = new Map<string, unknown>()
const freshHub = {
  customOrders: async (query: { code?: string }) =>
    parseHubOrderList(
      JSON.parse(
        JSON.stringify({
          orders: query.code && fresh.has(query.code) ? [fresh.get(query.code)] : [],
          serverNow: new Date().toISOString(),
        }),
      ),
    ),
} as unknown as HubClient
let app: ReturnType<typeof buildServer>
let owner: string
let ownerActor: Actor
const model = () => ({ id: h.modelId, code: 'lora', name: 'Лора' })

beforeAll(async () => {
  h = await intakeHarness()
  store = await tempStore('intake')
  app = buildServer({
    db: h.db,
    publicUrl: 'http://localhost:5173',
    secrets: { hub: false },
    sourceEnv: {},
    logger: createLogger({ level: 'silent' }),
    storage: store.roots,
    hubOrdersClient: () => freshHub,
  })
  await app.ready()
  owner = await signIn(app, 'owner', 'owner-password')
  const { rows } = await h.db.execute<{ id: string }>(
    sql`SELECT id FROM principals WHERE login = 'owner'`,
  )
  ownerActor = {
    type: 'person',
    id: rows[0]?.id as string,
    role: 'owner',
    models: ['lora'],
    name: 'Владелец',
    gender: 'm',
    sessionId: null,
    tokenId: null,
  }
  await setSwitch(h.db, 'dropbox.scan', h.modelId, true)
})
afterAll(async () => {
  await app?.close()
  await h?.close()
})

const fetch = () =>
  fetchHandler({
    factory: h.factory,
    store,
    fetchAheadGb: 25,
    retry: recordingRetry({ attempts: 2 }).policy,
  })

async function scan() {
  return runWork(h.db, {
    modelId: h.modelId,
    kind: 'scan',
    scope: h.sources.dropbox.id,
    dataset: 'full',
    handlers: { scan: scanHandler(h.factory) },
  })
}

/** Runs every queued fetch. */
const fetchAll = () => drain(h.db, ['fetch'], { fetch: fetch() })

/** What the media works leave for a draft: its master registered and verified. */
async function makeReady(draftId: string) {
  const { rows } = await h.db.execute<{ sha: string }>(sql`
    SELECT encode(source_sha256, 'hex') AS sha FROM inbox_drafts WHERE id = ${draftId}::uuid`)
  const sha = rows[0]?.sha as string
  const staged = await store.staged(sha)
  if (!staged) throw new Error(`nothing staged for ${draftId}`)
  await registerBlob(h.db, store, {
    file: staged.path,
    sha256: sha,
    ext: staged.ext,
    mediaKind: staged.ext === 'mp4' ? 'video' : 'image',
    owner: 'test:',
  })
  await withActorTx(
    h.db,
    { actor: SYSTEM_ACTOR('test'), action: 'test', requestId: randomUUID() },
    (tx) =>
      tx.execute(sql`
      UPDATE inbox_drafts
         SET master_sha256 = source_sha256, master_is_source = true, master_verified_at = now(),
             state = 'ready', ready_at = now()
       WHERE id = ${draftId}::uuid`),
  )
  // The media works of the draft are done.
  await h.db.execute(sql`
    UPDATE work_operations SET state = 'cancelled', finished_at = now()
     WHERE draft_id = ${draftId}::uuid AND kind <> 'fetch' AND state = 'pending'`)
}

async function groupOfPath(path: string) {
  const { rows } = await h.db.execute<{ group_id: string; draft_id: string }>(sql`
    SELECT group_id, id AS draft_id FROM inbox_drafts WHERE path = ${path}
     ORDER BY discovered_at DESC LIMIT 1`)
  const row = rows[0]
  if (!row) throw new Error(`no draft for ${path}`)
  return row
}

async function closed(groupId: string) {
  const { rows } = await h.db.execute<{ closed: boolean }>(sql`
    SELECT closed_at IS NOT NULL AS closed FROM inbox_groups WHERE id = ${groupId}::uuid`)
  return rows[0]?.closed
}

async function counter(type: string) {
  const { rows } = await h.db.execute<{ next: number }>(sql`
    SELECT next_number AS next FROM id_counters WHERE model_id = ${h.modelId}::uuid AND type = ${type}`)
  return rows[0]?.next
}

const accept = (group: string, key = newKey(), body: object = { as: 'default' }) =>
  call(app, {
    method: 'POST',
    url: `/api/v1/lora/inbox/groups/${group}:accept`,
    as: owner,
    key,
    body,
  })

describe('fetch (SPEC §6.1)', () => {
  it('stages checked bytes, writes the hash and queues the media of the draft', async () => {
    h.dropbox.tree.addFile(`${LORA_ROOT}/6. Life/Кухня/01.jpg`, 3000)
    h.dropbox.tree.addFile(`${LORA_ROOT}/6. Life/Кухня/02.mp4`, 5000)
    await scan()
    const outcomes = await fetchAll()
    expect(outcomes.map((o) => o.state)).toEqual(['succeeded', 'succeeded'])
    const { rows } = await h.db.execute<{
      path: string
      state: string
      verified: boolean
      kinds: string[]
    }>(sql`
      SELECT d.path, d.state, r.verified_at IS NOT NULL AS verified,
             array(SELECT w.kind FROM work_operations w WHERE w.draft_id = d.id AND w.kind <> 'fetch'
                   ORDER BY w.kind) AS kinds
        FROM inbox_drafts d JOIN source_revisions r ON r.id = d.source_revision_id
       WHERE d.path LIKE ${`${LORA_ROOT}/6. Life/Кухня/%`} ORDER BY d.path`)
    expect(rows).toEqual([
      {
        path: `${LORA_ROOT}/6. Life/Кухня/01.jpg`,
        state: 'processing',
        verified: true,
        kinds: ['derive_image'],
      },
      {
        path: `${LORA_ROOT}/6. Life/Кухня/02.mp4`,
        state: 'processing',
        verified: true,
        kinds: ['derive_video', 'encode_master'],
      },
    ])
  })

  it('resumes after a cut from the bytes it already has', async () => {
    h.dropbox.tree.addFile(`${LORA_ROOT}/6. Life/Длинный/01.jpg`, 200_000)
    await scan()
    // A cut after 50 kB, then the source is down longer than one attempt waits.
    h.dropbox.fail('cut', { endpoint: 'files/download', afterBytes: 50_000 })
    h.dropbox.fail('server_error', { endpoint: 'files/download', times: 5 })
    const [cut] = await fetchAll()
    expect(cut?.state).toBe('retry_wait')
    h.dropbox.clearFailures()
    await h.db.execute(
      sql`UPDATE work_operations SET next_attempt_at = now() WHERE id = ${cut?.id}::uuid`,
    )
    const [done] = await fetchAll()
    expect(done?.state).toBe('succeeded')
    expect(Number(done?.report?.resumed_from)).toBe(50_000)
  })

  it('bytes that changed during the download go to the next revision', async () => {
    // Dropbox downloads are pinned to the observed `rev`; Yandex Disk serves what is there now.
    const path = `${LORA_ROOT}/6. Life/Меняется/01.jpg`
    await setSwitch(h.db, 'ydisk.scan', h.modelId, true)
    h.yandex.tree.addFile(path, 4000)
    await runWork(h.db, {
      modelId: h.modelId,
      kind: 'scan',
      scope: h.sources.yandex.id,
      dataset: 'full',
      handlers: { scan: scanHandler(h.factory) },
    })
    h.yandex.tree.replace(path, 4000)
    await fetchAll()
    const { rows } = await h.db.execute<{ sequence_no: number; blocked: string | null }>(sql`
      SELECT r.sequence_no, d.blocked_reason AS blocked FROM inbox_drafts d
        JOIN source_revisions r ON r.id = d.source_revision_id
       WHERE d.path = ${`disk:${path}`} ORDER BY r.sequence_no`)
    expect(rows).toEqual([
      { sequence_no: 1, blocked: 'source_unavailable' },
      { sequence_no: 2, blocked: null },
    ])
  })
})

describe('a full prefetch', () => {
  it('holds a video without spending an attempt, however long the encoder takes; a photo passes', async () => {
    // The drafts staged above are not masters yet: with no prefetch budget the next video waits.
    const path = `${LORA_ROOT}/6. Life/Ждёт/01.mp4`
    const photo = `${LORA_ROOT}/6. Life/Ждёт/02.jpg`
    h.dropbox.tree.addFile(path, 3100)
    h.dropbox.tree.addFile(photo, 3200)
    await scan()
    const full = fetchHandler({
      factory: h.factory,
      store,
      fetchAheadGb: 0,
      retry: recordingRetry({ attempts: 2 }).policy,
    })
    const { rows: before } = await h.db.execute<{ id: string }>(sql`
      SELECT w.id FROM work_operations w JOIN inbox_drafts d ON d.id = w.draft_id
       WHERE w.kind = 'fetch' AND d.path = ${path}`)
    const id = before[0]?.id as string
    for (let round = 0; round < 6; round += 1) {
      await drain(h.db, ['fetch'], { fetch: full })
      await h.db.execute(sql`
        UPDATE work_operations SET next_attempt_at = now() WHERE id = ${id}::uuid`)
    }
    const { rows } = await h.db.execute<{ state: string; attempts: number; note: string }>(sql`
      SELECT state, attempt_no AS attempts, progress_note AS note FROM work_operations
       WHERE id = ${id}::uuid`)
    expect(rows[0]).toEqual({ state: 'retry_wait', attempts: 0, note: 'предзабор полон' })
    const { rows: photos } = await h.db.execute<{ state: string }>(sql`
      SELECT w.state FROM work_operations w JOIN inbox_drafts d ON d.id = w.draft_id
       WHERE w.kind = 'fetch' AND d.path = ${photo}`)
    expect(photos).toEqual([{ state: 'succeeded' }])
    const [done] = await fetchAll()
    expect(done?.state).toBe('succeeded')
  })
})

describe('a file gone before its fetch', () => {
  it('blocks the draft «исходник недоступен» instead of failing the work', async () => {
    // Dropbox still serves a removed file's revision; Yandex Disk answers 404.
    const path = `${LORA_ROOT}/6. Life/Исчез/01.jpg`
    await setSwitch(h.db, 'ydisk.scan', h.modelId, true)
    h.yandex.tree.addFile(path, 3300)
    await runWork(h.db, {
      modelId: h.modelId,
      kind: 'scan',
      scope: h.sources.yandex.id,
      dataset: 'full',
      handlers: { scan: scanHandler(h.factory) },
    })
    h.yandex.tree.remove(path)
    const [work] = await fetchAll()
    expect(work?.state).toBe('succeeded')
    expect(String(work?.report?.changed ?? work?.report?.vanished)).toMatch(/gone|true/)
    const { rows } = await h.db.execute<{ blocked: string | null }>(sql`
      SELECT blocked_reason AS blocked FROM inbox_drafts WHERE path = ${`disk:${path}`}`)
    expect(rows[0]?.blocked).toBe('source_unavailable')
  })

  it('a file seen again is fetched again: the block lifts and its bytes come', async () => {
    const path = `${LORA_ROOT}/6. Life/Вернулся/01.jpg`
    const away = '/Временно/01.jpg'
    const yandexScan = () =>
      runWork(h.db, {
        modelId: h.modelId,
        kind: 'scan',
        scope: h.sources.yandex.id,
        dataset: 'full',
        handlers: { scan: scanHandler(h.factory) },
      })
    await setSwitch(h.db, 'ydisk.scan', h.modelId, true)
    h.yandex.tree.addFile(path, 3400)
    await yandexScan()
    // Moved away between the listing and the fetch: the source answers 404.
    h.yandex.tree.move(path, away)
    const [gone] = await fetchAll()
    expect(String(gone?.report?.changed ?? gone?.report?.vanished)).toMatch(/gone|true/)
    // Back where it was, the same bytes: the same revision and its draft.
    h.yandex.tree.move(away, path)
    await yandexScan()
    const state = async () => {
      const { rows } = await h.db.execute<{ blocked: string | null; fetched: boolean }>(sql`
        SELECT blocked_reason AS blocked, source_sha256 IS NOT NULL AS fetched
          FROM inbox_drafts WHERE path = ${`disk:${path}`}`)
      return rows[0]
    }
    expect(await state()).toEqual({ blocked: null, fetched: false })
    const [again] = await fetchAll()
    expect(again?.state).toBe('succeeded')
    expect(await state()).toEqual({ blocked: null, fetched: true })
    // A scan after the bytes came queues nothing more.
    await yandexScan()
    expect(await fetchAll()).toEqual([])
  })
})

describe('accept (schema §5, §9.3)', () => {
  it('is refused without a verified master and never thins the group', async () => {
    const { group_id } = await groupOfPath(`${LORA_ROOT}/6. Life/Кухня/01.jpg`)
    const response = await accept(group_id)
    expect(response.statusCode).toBe(422)
    expect(response.json().details).toMatchObject({ reason: 'not_ready' })
  })

  it('issues the next number for a type without legacy and resolves the drafts', async () => {
    const one = await groupOfPath(`${LORA_ROOT}/6. Life/Кухня/01.jpg`)
    const two = await groupOfPath(`${LORA_ROOT}/6. Life/Кухня/02.mp4`)
    await makeReady(one.draft_id)
    await makeReady(two.draft_id)
    const before = await counter('LIFE')
    const response = await accept(one.group_id)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      item_id: `LIFE-${String(before).padStart(3, '0')}`,
      how: 'new',
    })
    expect(await counter('LIFE')).toBe((before as number) + 1)
    const { rows } = await h.db.execute<{
      outcome: string
      role: string
      ordinal: number | null
    }>(sql`
      SELECT d.outcome, m.role, m.ordinal FROM inbox_drafts d
        JOIN asset_versions v ON v.id = d.applied_version_id
        JOIN item_memberships m ON m.asset_id = v.asset_id
       WHERE d.group_id = ${one.group_id}::uuid ORDER BY d.path`)
    expect(rows).toEqual([
      { outcome: 'new_item', role: 'pic', ordinal: 1 },
      { outcome: 'new_item', role: 'clip', ordinal: 1 },
    ])
    const again = await accept(one.group_id)
    expect(again.statusCode).toBe(422)
    expect(again.json().code).toBe('case_resolved')
    // The staged sources are not needed once the master is a blob of an accepted version.
    const { rows: shas } = await h.db.execute<{ sha: string }>(sql`
      SELECT encode(source_sha256, 'hex') AS sha FROM inbox_drafts WHERE id = ${one.draft_id}::uuid`)
    expect(await store.staged(shas[0]?.sha as string)).toBeNull()
  })

  it('the object keeps the order a person set in «Приехало», not the order of arrival', async () => {
    const path = (name: string) => `${LORA_ROOT}/6. Life/Порядок/${name}`
    h.dropbox.tree.addFile(path('01.jpg'), 3401)
    h.dropbox.tree.addFile(path('02.jpg'), 3402)
    h.dropbox.tree.addFile(path('03.jpg'), 3403)
    await scan()
    await fetchAll()
    const [one, two, three] = await Promise.all(
      ['01.jpg', '02.jpg', '03.jpg'].map((name) => groupOfPath(path(name))),
    )
    for (const draft of [one, two, three]) await makeReady(draft?.draft_id as string)
    const group = one?.group_id as string
    const shown = await call(app, {
      method: 'GET',
      url: `/api/v1/lora/inbox/groups/${group}`,
      as: owner,
    })
    const order = [three, one, two].map((draft) => draft?.draft_id as string)
    const reordered = await call(app, {
      method: 'PATCH',
      url: `/api/v1/lora/inbox/groups/${group}/files`,
      as: owner,
      key: newKey(),
      ifMatch: shown.json().version,
      body: { order },
    })
    expect(reordered.statusCode).toBe(200)
    expect(reordered.json().files.map((file: { key: string }) => file.key)).toEqual(order)
    expect((await accept(group)).statusCode).toBe(200)
    const { rows } = await h.db.execute<{ path: string; ordinal: number }>(sql`
      SELECT d.path, m.ordinal FROM inbox_drafts d
        JOIN asset_versions v ON v.id = d.applied_version_id
        JOIN item_memberships m ON m.asset_id = v.asset_id
       WHERE d.group_id = ${group}::uuid ORDER BY m.display_position`)
    expect(rows).toEqual([
      { path: path('03.jpg'), ordinal: 1 },
      { path: path('01.jpg'), ordinal: 2 },
      { path: path('02.jpg'), ordinal: 3 },
    ])
  })

  it('one key gives one object and one number under a race; another key is refused', async () => {
    const path = `${LORA_ROOT}/6. Life/Длинный/01.jpg`
    const { group_id, draft_id } = await groupOfPath(path)
    await makeReady(draft_id)
    const before = await counter('LIFE')
    const key = newKey()
    const [a, b] = await Promise.all([accept(group_id, key), accept(group_id, key)])
    expect([a.statusCode, b.statusCode]).toEqual([200, 200])
    expect(a.json()).toEqual(b.json())
    expect(await counter('LIFE')).toBe((before as number) + 1)
    const other = await accept(group_id)
    expect(other.json().code).toBe('case_resolved')
  })

  it('a type with legacy numbers says the number is not issued yet', async () => {
    h.dropbox.tree.addFile(`${LORA_ROOT}/1. PPV/Новый бандл/master.jpg`, 3500)
    await scan()
    await fetchAll()
    const { group_id, draft_id } = await groupOfPath(`${LORA_ROOT}/1. PPV/Новый бандл/master.jpg`)
    await makeReady(draft_id)
    const before = await counter('PPV')
    const response = await accept(group_id)
    expect(response.statusCode).toBe(422)
    expect(response.json().code).toBe('number_not_issued')
    expect(await counter('PPV')).toBe(before)
  })

  it('a rollback after the number spends no number', async () => {
    h.dropbox.tree.addFile(`${LORA_ROOT}/9. SMM/Дамп/01.jpg`, 2500)
    await scan()
    await fetchAll()
    const { group_id, draft_id } = await groupOfPath(`${LORA_ROOT}/9. SMM/Дамп/01.jpg`)
    await makeReady(draft_id)
    const before = await counter('RAW')
    await expect(
      withActorTx(
        h.db,
        { actor: SYSTEM_ACTOR('test'), action: 'test', requestId: randomUUID() },
        async (tx) => {
          await acceptGroup(tx, model(), ownerActor, group_id, { as: 'default' })
          throw new Error('crash before commit')
        },
      ),
    ).rejects.toThrow('crash before commit')
    expect(await counter('RAW')).toBe(before)
    expect((await accept(group_id)).statusCode).toBe(200)
    expect(await counter('RAW')).toBe((before as number) + 1)
  })

  it('«Разделить» lifts «Видео среди фото»: a PPV with a master and two teasers can be accepted', async () => {
    const root = `${LORA_ROOT}/1. PPV/Три ролика`
    for (const name of ['master.mov', 'promo-1.mov', 'promo-2.mov']) {
      h.dropbox.tree.addFile(`${root}/${name}`, 5100)
    }
    await scan()
    const extra = await groupOfPath(`${root}/promo-2.mov`)
    await withActorTx(
      h.db,
      { actor: SYSTEM_ACTOR('test'), action: 'test', requestId: randomUUID() },
      (tx) =>
        tx.execute(sql`
          UPDATE inbox_drafts SET blocked_reason = 'video_in_set'
           WHERE group_id = ${extra.group_id}::uuid`),
    )
    const split = await call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${extra.group_id}:split`,
      as: owner,
      key: newKey(),
      body: { file_keys: [extra.draft_id] },
    })
    expect(split.statusCode).toBe(201)
    const { rows } = await h.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM inbox_drafts WHERE path LIKE ${`${root}/%`}
         AND blocked_reason IS NOT NULL`)
    expect(rows[0]?.n).toBe(0)
  })

  it('a ◆ answered on a group of the import is accepted at once, not lost out of «Новое»', async () => {
    // A set of the old disk with a video: the import refused it and marked the ◆ (auto-accept).
    const root = `${LORA_ROOT}/4. Sets/Старый пляж`
    h.dropbox.tree.addFile(`${root}/01.jpg`, 5201)
    h.dropbox.tree.addFile(`${root}/clip.mp4`, 5202)
    await scan()
    await fetchAll()
    const photo = await groupOfPath(`${root}/01.jpg`)
    const video = await groupOfPath(`${root}/clip.mp4`)
    expect(video.group_id).toBe(photo.group_id)
    await makeReady(photo.draft_id)
    await makeReady(video.draft_id)
    await withActorTx(
      h.db,
      { actor: SYSTEM_ACTOR('test'), action: 'test', requestId: randomUUID() },
      async (tx) => {
        await tx.execute(sql`
          UPDATE inbox_groups
             SET proposed_type = 'SET',
                 evidence = coalesce(evidence, '{}'::jsonb)
                   || jsonb_build_object('legacy', jsonb_build_object('unit', '4. Sets/Старый пляж'),
                                         'queue', 'video_in_set')
           WHERE id = ${photo.group_id}::uuid`)
        await tx.execute(sql`
          UPDATE inbox_drafts SET blocked_reason = 'video_in_set'
           WHERE group_id = ${photo.group_id}::uuid`)
      },
    )
    const listed = async (state: string) =>
      (
        await call(app, { method: 'GET', url: `/api/v1/lora/inbox?state=${state}`, as: owner })
      ).json().items as { id: string; state: { kind: string; item_id?: string; by?: object } }[]
    expect((await listed('active')).find((g) => g.id === photo.group_id)?.state).toEqual({
      kind: 'decision',
      decision: 'video_in_set',
    })

    const decided = await call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${photo.group_id}:decide`,
      as: owner,
      key: newKey(),
      body: { decision: 'video_in_set', destination: 'raw' },
    })
    expect(decided.statusCode, decided.body).toBe(200)
    // Nothing is in dispute any more: the set goes by the hand of the person who answered,
    // and the video with it as raw material (SPEC §6.3), both in «Решённое».
    expect(decided.json().state).toMatchObject({
      kind: 'accepted',
      how: 'new',
      by: { type: 'person', name: 'Владелец' },
    })
    const accepted = await listed('accepted')
    const set = accepted.find((g) => g.id === photo.group_id)
    expect(set?.state.item_id).toMatch(/^SET-/)
    const { rows } = await h.db.execute<{ group_id: string }>(sql`
      SELECT group_id FROM inbox_drafts WHERE id = ${video.draft_id}::uuid`)
    const raw = accepted.find((g) => g.id === rows[0]?.group_id)
    expect(raw?.state.item_id).toMatch(/^RAW-/)
    const active = (await listed('active')).map((g) => g.id)
    expect(active).not.toContain(photo.group_id)
    expect(active).not.toContain(rows[0]?.group_id)
  })

  it('nobody answered about the second person: the object stays «не проверено» (SPEC §7)', async () => {
    const flagAfter = async (name: string, answer: boolean | null) => {
      const path = `${LORA_ROOT}/6. Life/Второй человек ${name}/01.jpg`
      h.dropbox.tree.addFile(path, 2700 + name.length)
      await scan()
      await fetchAll()
      const { group_id, draft_id } = await groupOfPath(path)
      await makeReady(draft_id)
      if (answer !== null) {
        const group = await call(app, {
          method: 'GET',
          url: `/api/v1/lora/inbox/groups/${group_id}`,
          as: owner,
        })
        const saved = await call(app, {
          method: 'PATCH',
          url: `/api/v1/lora/inbox/groups/${group_id}`,
          as: owner,
          key: newKey(),
          ifMatch: group.json().version,
          body: { second_person: answer },
        })
        expect(saved.statusCode, saved.body).toBe(200)
      }
      const accepted = await accept(group_id)
      expect(accepted.statusCode, accepted.body).toBe(200)
      const id = accepted.json().item_id as string
      const { rows } = await h.db.execute<{ flag: boolean | null }>(sql`
        SELECT has_second_person AS flag FROM content_items
         WHERE model_id = ${h.modelId}::uuid AND public_item_id(type, number) = ${id}`)
      const page = await call(app, { method: 'GET', url: `/api/v1/lora/i/${id}`, as: owner })
      expect(page.json().entry.second_person).toBe(rows[0]?.flag)
      return rows[0]?.flag
    }
    expect(await flagAfter('без ответа', null)).toBeNull()
    expect(await flagAfter('нет', false)).toBe(false)
    expect(await flagAfter('есть', true)).toBe(true)
  })

  it('the object shows its folder and source: «На Dropbox», a path in words and a link', async () => {
    const path = `${LORA_ROOT}/6. Life/Папка с пробелом [x]/01.jpg`
    h.dropbox.tree.addFile(path, 2900)
    await scan()
    await fetchAll()
    const { group_id, draft_id } = await groupOfPath(path)
    await makeReady(draft_id)
    const accepted = await accept(group_id)
    expect(accepted.statusCode, accepted.body).toBe(200)
    const page = await call(app, {
      method: 'GET',
      url: `/api/v1/lora/i/${accepted.json().item_id}`,
      as: owner,
    })
    expect(page.json().ydisk).toMatchObject({
      source: 'dropbox',
      path: '6. Life / Папка с пробелом [x]',
      url: `https://www.dropbox.com/home/Lora/6.%20Life/${encodeURIComponent('Папка с пробелом [x]')}`,
    })
  })

  it('the day of shooting comes from EXIF of the bytes; a camera without a clock gives none', async () => {
    const dayAfter = async (name: string, shot: string) => {
      const path = `${LORA_ROOT}/6. Life/Съёмка ${name}/01.jpg`
      h.dropbox.tree.addFile(path, 3100 + name.length)
      await scan()
      await fetchAll()
      const { group_id, draft_id } = await groupOfPath(path)
      await makeReady(draft_id)
      await h.db.execute(sql`
        INSERT INTO blob_probes (sha256, kind, recipe_digest, shot_at_local)
        SELECT source_sha256, 'exif', 'test', ${shot}::timestamp FROM inbox_drafts
         WHERE id = ${draft_id}::uuid`)
      const accepted = await accept(group_id)
      expect(accepted.statusCode, accepted.body).toBe(200)
      const page = await call(app, {
        method: 'GET',
        url: `/api/v1/lora/i/${accepted.json().item_id}`,
        as: owner,
      })
      return page.json().entry.shot_on
    }
    expect(await dayAfter('днём', '2026-08-06 14:02:00')).toBe('2026-08-06')
    expect(await dayAfter('без часов', '1970-01-01 00:00:00')).toBeNull()
  })

  it('reject keeps the bytes; reopen brings the draft back to «готово»', async () => {
    h.dropbox.tree.addFile(`${LORA_ROOT}/6. Life/Лишнее/01.jpg`, 2600)
    await scan()
    await fetchAll()
    const { group_id, draft_id } = await groupOfPath(`${LORA_ROOT}/6. Life/Лишнее/01.jpg`)
    await makeReady(draft_id)
    const rejected = await call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${group_id}:reject`,
      as: owner,
      key: newKey(),
      body: { reason: 'не то' },
    })
    expect(rejected.statusCode).toBe(200)
    expect(rejected.json().state).toMatchObject({ kind: 'rejected', reason: 'не то' })
    // Nothing is left to decide: the group is closed, not a «zombie» open with no file.
    expect(await closed(group_id)).toBe(true)
    const { rows } = await h.db.execute<{ state: string; key: string }>(sql`
      SELECT b.state, b.storage_key AS key FROM inbox_drafts d JOIN blobs b ON b.sha256 = d.master_sha256
       WHERE d.id = ${draft_id}::uuid`)
    expect(rows[0]?.state).toBe('present')
    expect(existsSync(store.path(rows[0]?.key as string))).toBe(true)
    const reopened = await call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/drafts/${group_id}:restore`,
      as: owner,
      key: newKey(),
    })
    expect(reopened.statusCode).toBe(200)
    expect(reopened.json().state).toMatchObject({ kind: 'ready', note: { kind: 'new' } })
    expect(await closed(group_id)).toBe(false)
  })
})

describe('duplicates (SPEC §6.2)', () => {
  it('an exact duplicate becomes an alias by itself; its path is an alias of the file', async () => {
    const original = h.dropbox.tree.get(`${LORA_ROOT}/6. Life/Кухня/01.jpg`)?.bytes as Buffer
    h.dropbox.tree.addFile(`${LORA_ROOT}/6. Life/Копия/01 copy.jpg`, original)
    await scan()
    await fetchAll()
    const { rows } = await h.db.execute<{ state: string; outcome: string; alias: boolean }>(sql`
      SELECT d.state, d.outcome,
             EXISTS (SELECT 1 FROM aliases a WHERE a.value_raw = d.path AND a.kind = 'legacy_path') AS alias
        FROM inbox_drafts d WHERE d.path = ${`${LORA_ROOT}/6. Life/Копия/01 copy.jpg`}`)
    expect(rows[0]).toEqual({ state: 'resolved', outcome: 'alias', alias: true })
    // Its only file decided by itself: the group is closed.
    const copy = await groupOfPath(`${LORA_ROOT}/6. Life/Копия/01 copy.jpg`)
    expect(await closed(copy.group_id)).toBe(true)
    const done = await call(app, {
      method: 'GET',
      url: '/api/v1/lora/inbox?state=accepted',
      as: owner,
    })
    const decided = done
      .json()
      .items.map((item: { state: { how: string; file_key?: string } }) => item.state)
    expect(decided).toContainEqual(
      expect.objectContaining({
        how: 'duplicate',
        item_id: expect.stringMatching(/^LIFE-\d{3}$/),
        file_key: 'pic01',
      }),
    )
  })

  it('custom ↔ PPV is not an alias: a new object over the same bytes, linked as a candidate', async () => {
    h.dropbox.tree.addFile(`${LORA_ROOT}/3. Customs/12:00 заказ.mp4`, 6000)
    await scan()
    await fetchAll()
    const custom = await groupOfPath(`${LORA_ROOT}/3. Customs/12:00 заказ.mp4`)
    await makeReady(custom.draft_id)
    expect((await accept(custom.group_id)).statusCode).toBe(200)
    const bytes = h.dropbox.tree.get(`${LORA_ROOT}/3. Customs/12:00 заказ.mp4`)?.bytes as Buffer
    h.dropbox.tree.addFile(`${LORA_ROOT}/1. PPV/Из кастома/master.mp4`, bytes)
    await scan()
    await fetchAll()
    const { rows } = await h.db.execute<{ state: string; candidate: boolean }>(sql`
      SELECT d.state, EXISTS (SELECT 1 FROM inbox_draft_candidates c
                               WHERE c.draft_id = d.id AND c.kind = 'exact_duplicate') AS candidate
        FROM inbox_drafts d WHERE d.path = ${`${LORA_ROOT}/1. PPV/Из кастома/master.mp4`}`)
    expect(rows[0]).toEqual({ state: 'processing', candidate: true })
  })
})

describe('duplicates among open drafts (SPEC §6.2, schema §5)', () => {
  const life = (path: string) => `${LORA_ROOT}/6. Life/${path}`

  it('twins in one group: one file, the other an alias of it without a master of its own', async () => {
    h.dropbox.tree.addFile(life('Двойня/01.jpg'), 3100)
    h.dropbox.tree.addFile(
      life('Двойня/01 (1).jpg'),
      h.dropbox.tree.get(life('Двойня/01.jpg'))?.bytes as Buffer,
    )
    await scan()
    await fetchAll()
    const first = await groupOfPath(life('Двойня/01.jpg'))
    const twin = await groupOfPath(life('Двойня/01 (1).jpg'))
    expect(twin.group_id).toBe(first.group_id)
    await makeReady(first.draft_id)
    const response = await accept(first.group_id)
    expect(response.statusCode).toBe(200)
    const { rows } = await h.db.execute<{
      path: string
      outcome: string
      same: boolean
      decided: boolean
      files: number
      alias: boolean
    }>(sql`
      SELECT d.path, d.outcome, d.decided_by IS NOT NULL AS decided,
             d.applied_version_id = (SELECT applied_version_id FROM inbox_drafts WHERE id = ${first.draft_id}::uuid) AS same,
             (SELECT count(*)::int FROM item_memberships m WHERE m.item_id = d.applied_item_id) AS files,
             EXISTS (SELECT 1 FROM aliases a WHERE a.value_raw = d.path AND a.kind = 'legacy_path') AS alias
        FROM inbox_drafts d WHERE d.group_id = ${first.group_id}::uuid ORDER BY d.path`)
    expect(rows).toEqual([
      {
        path: life('Двойня/01 (1).jpg'),
        outcome: 'alias',
        same: true,
        decided: true,
        files: 1,
        alias: true,
      },
      {
        path: life('Двойня/01.jpg'),
        outcome: 'new_item',
        same: true,
        decided: true,
        files: 1,
        alias: true,
      },
    ])
  })

  it('an open draft in another group becomes an alias when its bytes are accepted', async () => {
    h.dropbox.tree.addFile(life('Оригинал/01.jpg'), 3200)
    h.dropbox.tree.addFile(
      life('Повтор/01.jpg'),
      h.dropbox.tree.get(life('Оригинал/01.jpg'))?.bytes as Buffer,
    )
    await scan()
    await fetchAll()
    const original = await groupOfPath(life('Оригинал/01.jpg'))
    const copy = await groupOfPath(life('Повтор/01.jpg'))
    expect(copy.group_id).not.toBe(original.group_id)
    await makeReady(original.draft_id)
    expect((await accept(original.group_id)).statusCode).toBe(200)
    const { rows } = await h.db.execute<{ state: string; outcome: string; alias: boolean }>(sql`
      SELECT d.state, d.outcome,
             EXISTS (SELECT 1 FROM aliases a WHERE a.value_raw = d.path AND a.kind = 'legacy_path') AS alias
        FROM inbox_drafts d WHERE d.id = ${copy.draft_id}::uuid`)
    expect(rows[0]).toEqual({ state: 'resolved', outcome: 'alias', alias: true })
    // The second group is not a second object: accepting it has nothing left.
    expect((await accept(copy.group_id)).json().code).toBe('case_resolved')
  })
})

describe('a promo pack (SPEC §7.1, DESIGN §4.8)', () => {
  const patch = (group: string, version: number, body: object) =>
    call(app, {
      method: 'PATCH',
      url: `/api/v1/lora/inbox/groups/${group}`,
      as: owner,
      key: newKey(),
      ifMatch: version,
      body,
    })
  const groupView = async (group: string) =>
    (
      await call(app, { method: 'GET', url: `/api/v1/lora/inbox/groups/${group}`, as: owner })
    ).json()

  it('a folder of a channel becomes a new collection, the next pack fills the chosen one', async () => {
    const first = `${LORA_ROOT}/9. SMM/Instagram/Октябрь/01.jpg`
    const second = `${LORA_ROOT}/9. SMM/Instagram/Ноябрь/02.jpg`
    h.dropbox.tree.addFile(first, 4401)
    h.dropbox.tree.addFile(second, 4402)
    await scan()
    await fetchAll()
    const one = await groupOfPath(first)
    await makeReady(one.draft_id)
    const ready = await groupView(one.group_id)
    expect(ready).toMatchObject({
      state: { kind: 'ready', note: { kind: 'promo', channel: 'instagram' } },
      accept_block: null,
      fields: { type: 'promo', channel: 'instagram', collection: null },
    })
    const made = await accept(one.group_id)
    expect(made.statusCode).toBe(200)
    const collection = made.json().item_id as string
    expect(collection).toMatch(/^PRM-/)
    expect(made.json()).toMatchObject({ how: 'new', next_step: null })
    const { rows } = await h.db.execute<{ channel: string; role: string }>(sql`
      SELECT ch.code AS channel, m.role FROM content_items i
        JOIN promo_channels ch ON ch.id = i.promo_channel_id
        JOIN item_memberships m ON m.item_id = i.id
       WHERE i.created_from_group_id = ${one.group_id}::uuid`)
    expect(rows).toEqual([{ channel: 'instagram', role: 'pic' }])

    const two = await groupOfPath(second)
    await makeReady(two.draft_id)
    const before = await groupView(two.group_id)
    const chosen = await patch(two.group_id, before.version, { collection: collection })
    expect(chosen.statusCode).toBe(200)
    expect(chosen.json().fields).toMatchObject({ channel: 'instagram', collection })
    const added = await accept(two.group_id)
    expect(added.json()).toMatchObject({ item_id: collection, how: 'extend' })
  })

  it('a pack typed «Промо» without a channel says so before the click; the channel is saved', async () => {
    const path = `${LORA_ROOT}/8. Other/Для канала/03.jpg`
    h.dropbox.tree.addFile(path, 4403)
    await scan()
    await fetchAll()
    const { group_id, draft_id } = await groupOfPath(path)
    await makeReady(draft_id)
    const typed = await patch(group_id, (await groupView(group_id)).version, { type: 'promo' })
    expect(typed.json()).toMatchObject({
      state: { kind: 'ready' },
      accept_block: 'Сначала выберите канал',
    })
    expect((await accept(group_id)).statusCode).toBe(422)
    const channel = await patch(group_id, typed.json().version, { channel: 'gif-sites' })
    expect(channel.json()).toMatchObject({
      state: { kind: 'ready', note: { kind: 'promo', channel: 'gif-sites' } },
      accept_block: null,
    })
    expect((await accept(group_id)).json().item_id).toMatch(/^PRM-/)
  })

  it('«Разложить по папкам» moves every file to the group of its own folder', async () => {
    h.dropbox.tree.addFile(`${LORA_ROOT}/4. Sets/Общая/01.jpg`, 4501)
    h.dropbox.tree.addFile(`${LORA_ROOT}/4. Sets/Общая/Утро/02.jpg`, 4502)
    h.dropbox.tree.addFile(`${LORA_ROOT}/4. Sets/Общая/Вечер/03.jpg`, 4503)
    await scan()
    const { group_id } = await groupOfPath(`${LORA_ROOT}/4. Sets/Общая/01.jpg`)
    const decided = await call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${group_id}:decide`,
      as: owner,
      key: newKey(),
      body: { decision: 'split_folders' },
    })
    expect(decided.statusCode).toBe(200)
    expect(decided.json()).toMatchObject({ title: 'Общая', file_count: 1 })
    const { rows } = await h.db.execute<{ title: string; type: string; files: number }>(sql`
      SELECT g.proposed_title AS title, g.proposed_type AS type, count(*)::int AS files
        FROM inbox_drafts d JOIN inbox_groups g ON g.id = d.group_id
       WHERE d.path LIKE ${`${LORA_ROOT}/4. Sets/Общая/%`}
       GROUP BY g.model_id, g.id ORDER BY g.proposed_title`)
    expect(rows).toEqual([
      { title: 'Вечер', type: 'SET', files: 1 },
      { title: 'Общая', type: 'SET', files: 1 },
      { title: 'Утро', type: 'SET', files: 1 },
    ])
  })
})

describe('which order a new custom is (SPEC §8.2, DESIGN §6.1, §6.6)', () => {
  let codes = 9100
  const hubOrders: Record<string, unknown>[] = []
  /** The last read of Hub's orders, and the rule after it, as the work `hub_orders` runs them. */
  const readHub = async (orders: readonly Record<string, unknown>[]) => {
    await h.db.execute(sql`
      INSERT INTO hub_order_reads (model_id, read_at, orders)
      VALUES (${h.modelId}::uuid, now(), ${JSON.stringify(orders)}::jsonb)
      ON CONFLICT (model_id) DO UPDATE SET orders = EXCLUDED.orders, read_at = now()`)
    await withActorTx(
      h.db,
      { actor: SYSTEM_ACTOR('worker'), action: 'work.succeeded', requestId: randomUUID() },
      (tx) => suggestOrders(tx, h.modelId),
    )
  }
  /** A hub order at the model (package N): the rule proposes only the hub's orders. */
  const hubOrderOf = (
    code: string,
    fields: {
      brief: string
      duration?: string
      wantsPhotos?: number
      line?: { excerpt: string; ref: string; at: string }
    },
  ) => ({
    id: Number(code.slice(2)),
    code,
    pageLabel: null,
    platform: null,
    model: null,
    fan: null,
    buyer: null,
    card: {
      task: fields.brief,
      duration: fields.duration ?? '6 минут',
      wantsVideo: true,
      wantsPhotos: fields.wantsPhotos ?? 0,
    },
    what: fields.brief,
    deadlineOn: null,
    state: 'at_model',
    stateAt: '2026-10-28T10:00:00.000Z',
    stateNote: null,
    stateRef: null,
    telegramRefs: [`tg:7000000001/7/${code.slice(2)}`],
    contentopsRef: null,
    overdueDays: null,
    partsDone: [],
    openRevisions: 0,
    version: 1,
    createdAt: '2026-10-28T10:00:00.000Z',
    updatedAt: '2026-10-28T10:00:00.000Z',
    cardText: `📦 Описание заказа · ${code}`,
    sourceText: null,
    messages: fields.line
      ? [
          {
            telegramRef: fields.line.ref,
            eventRef: null,
            ordinal: 0,
            kind: 'delivery',
            part: 'video',
            complete: null,
            at: fields.line.at,
            author: 'Модель',
            excerpt: fields.line.excerpt,
            doneAt: null,
            retractedAt: null,
          },
        ]
      : [],
  })
  const newOrder = async (fields: Parameters<typeof hubOrderOf>[1]) => {
    const code = `K-${++codes}`
    hubOrders.push(hubOrderOf(code, fields))
    await readHub(hubOrders)
    return { id: code }
  }
  const groupView = async (group: string) =>
    (
      await call(app, { method: 'GET', url: `/api/v1/lora/inbox/groups/${group}`, as: owner })
    ).json()
  /** A file the model uploads after the card. */
  const upload = (path: string, size: number) =>
    h.dropbox.tree.addFile(path, size, {
      created: new Date('2026-11-01T10:00:00Z'),
      modified: new Date('2026-11-01T10:00:00Z'),
    })
  const orderRow = async (group: string) => {
    const { rows } = await h.db.execute<{ code: string | null }>(sql`
      SELECT hub_order_code AS code FROM inbox_groups WHERE id = ${group}::uuid`)
    return rows[0]?.code ?? null
  }
  const deliveries = async (code: string) => {
    const { rows } = await h.db.execute<{ part: string; files: number }>(sql`
      SELECT d.part,
             (SELECT count(*)::int FROM asset_manifest_entries e WHERE e.manifest_id = d.manifest_id)
               AS files
        FROM hub_order_deliveries d
       WHERE d.model_id = ${h.modelId}::uuid AND d.order_code = ${code} AND d.retracts_id IS NULL
       ORDER BY d.linked_at`)
    return rows
  }

  // `.mp4`: the test's master of a `.mov` is registered as a photo (see `makeReady`).
  it('one order by the words of its brief in another alphabet and the length is chosen by itself', async () => {
    const order = await newOrder({
      brief: 'Минет и наездница, в конце скажи go hard',
      duration: '6 минут',
    })
    const path = `${LORA_ROOT}/3. Customs/6-08 го хард.mp4`
    upload(path, 5101)
    await scan()
    const { group_id, draft_id } = await groupOfPath(path)
    expect(await orderRow(group_id)).toBe(order.id)
    await fetchAll()
    await makeReady(draft_id)
    const group = await groupView(group_id)
    expect(group.state).toMatchObject({
      kind: 'ready',
      note: { kind: 'order_part', order_id: order.id, proposed: true },
    })
    expect(group.hints).toEqual([
      expect.objectContaining({
        kind: 'order_match',
        text: expect.stringMatching(new RegExp(`^Заказ ${order.id} «.*«хард»`)),
      }),
    ])
    // «Принять N» of the screen leaves it to a person; «Принять как сдачу» links it.
    expect(needsOwnAccept(InboxGroupSchema.parse(group))).toBe(true)
    expect((await accept(group_id)).json()).toMatchObject({ how: 'delivery' })
    expect(await deliveries(order.id)).toEqual([{ part: 'video', files: 1 }])
  })

  it('a second order of the same words turns the choice into a question', async () => {
    const first = await newOrder({ brief: 'Свечи в ванной с пеной', duration: '3 минуты' })
    const path = `${LORA_ROOT}/3. Customs/4-30 свечи в ванной.mov`
    upload(path, 5106)
    await scan()
    const { group_id } = await groupOfPath(path)
    expect(await orderRow(group_id)).toBe(first.id)
    const second = await newOrder({ brief: 'Свечи в ванной, второй вариант', duration: '3 минуты' })
    expect(await orderRow(group_id)).toBeNull()
    const group = await groupView(group_id)
    expect(group.state).toEqual({ kind: 'decision', decision: 'which_order' })
    expect(group.candidates.map((one: { order_id: string }) => one.order_id).sort()).toEqual(
      [first.id, second.id].sort(),
    )
    expect(group.hints).toEqual([])
    // «Этот заказ» on one of them ends the rule's word: the next read leaves it as it is.
    const chosen = await call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${group_id}:decide`,
      as: owner,
      key: newKey(),
      body: { decision: 'which_order', order_id: second.id },
    })
    expect(chosen.statusCode, chosen.body).toBe(200)
    await readHub(hubOrders)
    expect(await orderRow(group_id)).toBe(second.id)
  })

  it('a custom that came before its order gets it at the next read of Hub', async () => {
    const path = `${LORA_ROOT}/3. Customs/5-10 шпагат у стены.mov`
    upload(path, 5102)
    await scan()
    const { group_id } = await groupOfPath(path)
    expect(await orderRow(group_id)).toBeNull()
    const order = await newOrder({ brief: 'Шпагат у стены в чулках', duration: '5 минут' })
    expect(await orderRow(group_id)).toBe(order.id)
  })

  it('two orders by the words ask «Какой заказ?» without a choice', async () => {
    await newOrder({ brief: 'Йога на балконе утром', duration: '3 минуты' })
    await newOrder({ brief: 'Йога на балконе вечером', duration: '3 минуты' })
    const path = `${LORA_ROOT}/3. Customs/3-20 йога на балконе.mov`
    upload(path, 5103)
    await scan()
    const { group_id } = await groupOfPath(path)
    expect(await orderRow(group_id)).toBeNull()
    const group = await groupView(group_id)
    expect(group.state).toEqual({ kind: 'decision', decision: 'which_order' })
    expect(group.candidates).toHaveLength(2)
  })

  it('an order of the archive the group has is never taken off or doubled by the rule', async () => {
    // Before the audit of 03.12.2026 the rule chose ContentOps' own orders (W0-4): such a group
    // keeps its order, and a hub order of the same words never fails the scan or the read.
    const created = await call(app, {
      method: 'POST',
      url: '/api/v1/lora/orders',
      as: owner,
      key: newKey(),
      body: {
        message_url: 'https://t.me/c/2627984998/7/7999',
        card_author: 'Чаттер',
        card_at: '2026-10-28T10:00:00Z',
        buyer: null,
        account: null,
        brief: 'Прыжки на батуте',
        duration_raw: '4 минуты',
        wants_video: true,
        wants_photos: 0,
        deadline: null,
        fan_name: 'unknown',
        card_text: null,
      },
    })
    expect(created.statusCode, created.body).toBe(201)
    const path = `${LORA_ROOT}/3. Customs/4-10 прыжки на батуте.mov`
    upload(path, 5107)
    await scan()
    const { group_id } = await groupOfPath(path)
    const before = await groupView(group_id)
    const archived = await call(app, {
      method: 'PATCH',
      url: `/api/v1/lora/inbox/groups/${group_id}`,
      as: owner,
      key: newKey(),
      ifMatch: before.version,
      body: { order_id: created.json().id },
    })
    expect(archived.statusCode, archived.body).toBe(200)
    await newOrder({ brief: 'Прыжки на батуте в купальнике', duration: '4 минуты' })
    const { rows } = await h.db.execute<{ archive: string | null; hub: string | null }>(sql`
      SELECT custom_order_id::text AS archive, hub_order_code AS hub
        FROM inbox_groups WHERE id = ${group_id}::uuid`)
    expect(rows).toEqual([{ archive: expect.any(String), hub: null }])
    expect((await groupView(group_id)).fields.order_id).toBe(rows[0]?.archive)
  })

  it('an order recorded after the last read is asked of Hub by its code', async () => {
    const path = `${LORA_ROOT}/3. Customs/Свежий заказ.mp4`
    upload(path, 5108)
    await scan()
    const { group_id } = await groupOfPath(path)
    const before = await groupView(group_id)
    const choose = (code: string) =>
      call(app, {
        method: 'PATCH',
        url: `/api/v1/lora/inbox/groups/${group_id}`,
        as: owner,
        key: newKey(),
        ifMatch: before.version,
        body: { order_id: code },
      })
    // Not in Hub at all: as before, «нет в последнем чтении Hub».
    expect((await choose('K-9998')).statusCode).toBe(404)
    // Recorded a minute ago on the model's page (`freshHub`): found by its code and added to
    // the read. Another model's order is not this model's to take.
    await withActorTx(
      h.db,
      { actor: SYSTEM_ACTOR('test'), action: 'test', requestId: randomUUID() },
      (tx) =>
        tx.execute(sql`
          UPDATE accounts SET hub_page_ref = 'lora-1'
           WHERE model_id = ${h.modelId}::uuid AND code = 'lora-1'`),
    )
    fresh.set('K-9997', {
      ...hubOrderOf('K-9997', { brief: 'Чужой заказ' }),
      pageLabel: 'someone-else',
    })
    expect((await choose('K-9997')).statusCode).toBe(404)
    fresh.set('K-9999', {
      ...hubOrderOf('K-9999', { brief: 'Свежий заказ из Hub' }),
      pageLabel: 'lora-1',
    })
    const chosen = await choose('K-9999')
    expect(chosen.statusCode, chosen.body).toBe(200)
    expect(chosen.json()).toMatchObject({ fields: { order_id: 'K-9999' } })
    const { rows } = await h.db.execute<{ codes: string[] }>(sql`
      SELECT array_agg(one ->> 'code') AS codes FROM hub_order_reads, jsonb_array_elements(orders) one
       WHERE model_id = ${h.modelId}::uuid`)
    expect(rows[0]?.codes).toContain('K-9999')
  })

  /** An agent with a manager's rights on Лора (SPEC §11.1): its bearer token. */
  let agentToken: string | null = null
  const agent = async () => {
    if (agentToken) return agentToken
    const on = await call(app, {
      method: 'PATCH',
      url: '/api/v1/admin/integrations/agents',
      as: owner,
      key: newKey(),
      body: { switches: { enabled: true } },
    })
    expect(on.statusCode, on.body).toBe(200)
    const added = await call(app, {
      method: 'POST',
      url: '/api/v1/admin/agents',
      as: owner,
      key: newKey(),
      body: { name: 'Агент приёмки', role: 'manager', models: ['lora'] },
    })
    const token = await call(app, {
      method: 'POST',
      url: `/api/v1/admin/agents/${added.json().id}/tokens`,
      as: owner,
      key: newKey(),
      body: { agent_id: added.json().id, expires_in_days: null },
    })
    agentToken = `Bearer ${token.json().secret}`
    return agentToken
  }
  const mark = async (group: string, as: string, body: unknown, version?: number) =>
    call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${group}:mark`,
      as,
      key: newKey(),
      ifMatch: version ?? (await groupView(group)).version,
      body,
    })
  /** A markup of every file of the group: each video by its picture and its sound. */
  const markupOf = async (group: string) => ({
    ...MARKUP,
    files: (await groupView(group)).files.map((file: { key: string }) => ({
      file_key: file.key,
      look: 'Одна у окна, медленно поворачивается к камере',
      sound: 'Речи нет, тихая музыка',
    })),
  })
  const MARKUP = {
    sure: false,
    question: 'Это заказ?',
    reason: 'прислано без карточки',
    not_content: true,
    checks: [{ ok: false, text: 'Карточки нет' }],
    context: [{ author: 'Чаттер', at: '1 ноя, 10:00', text: 'прислала видео', action: true }],
  }

  it('an order an agent chose is confirmed one group at a time: «Положить N» leaves it', async () => {
    const order = await newOrder({ brief: 'Балкон и зонт', duration: '2 минуты' })
    const path = `${LORA_ROOT}/3. Customs/ролик для чата.mp4`
    upload(path, 5181)
    await scan()
    const { group_id, draft_id } = await groupOfPath(path)
    expect(await orderRow(group_id)).toBeNull()
    await fetchAll()
    await makeReady(draft_id)
    const before = await groupView(group_id)
    const chosen = await call(app, {
      method: 'PATCH',
      url: `/api/v1/lora/inbox/groups/${group_id}`,
      as: await agent(),
      key: newKey(),
      ifMatch: before.version,
      body: { order_id: order.id },
    })
    expect(chosen.statusCode, chosen.body).toBe(200)
    expect(chosen.json().state).toMatchObject({
      kind: 'ready',
      note: { kind: 'order_part', order_id: order.id, proposed: true },
    })
    const many = await call(app, {
      method: 'POST',
      url: '/api/v1/lora/inbox/groups:accept',
      as: owner,
      key: newKey(),
      body: { group_ids: [group_id] },
    })
    expect(many.json().results).toEqual([
      { id: group_id, ok: false, code: 'order_unconfirmed', accepted: null },
    ])
    // «Да, это K-…» on the group itself: a delivery of the order.
    expect((await accept(group_id)).json()).toMatchObject({ how: 'delivery' })
    expect(await deliveries(order.id)).toEqual([{ part: 'video', files: 1 }])
  })

  it('the markup holds for its files only, an agent or a manager writes it, a person wins', async () => {
    const reader = await addPerson(app, owner, {
      name: 'Читатель',
      login: 'markup-reader',
      role: 'reader',
      models: ['lora'],
    })
    const first = `${LORA_ROOT}/3. Customs/Разметка/a.mp4`
    upload(first, 5191)
    await scan()
    const { group_id } = await groupOfPath(first)
    const full = await markupOf(group_id)
    const [only] = full.files
    expect((await mark(group_id, reader.session, full)).statusCode).toBe(403)
    // Not sure without a question is refused by the contract.
    expect((await mark(group_id, await agent(), { ...full, question: null })).statusCode).toBe(400)
    // Every file, a video by its picture and its sound: the server checks, not the prompt.
    const none = await mark(group_id, await agent(), { ...full, files: [] })
    expect(none.statusCode).toBe(422)
    expect(none.json()).toMatchObject({
      code: 'markup_incomplete',
      details: { missing: [{ file_key: only?.file_key, lacks: ['file'] }] },
    })
    const mute = await mark(group_id, await agent(), {
      ...full,
      files: [{ file_key: only?.file_key, look: 'Одна у окна' }],
    })
    expect(mute.json()).toMatchObject({
      code: 'markup_incomplete',
      details: { missing: [{ file_key: only?.file_key, lacks: ['sound'] }] },
    })
    // Two agents at once: the one with an old version is refused, nothing is overwritten.
    const version = (await groupView(group_id)).version
    const marked = await mark(group_id, await agent(), full, version)
    expect(marked.statusCode, marked.body).toBe(200)
    expect((await mark(group_id, await agent(), full, version)).statusCode).toBe(412)
    expect(marked.json().markup).toMatchObject({
      sure: false,
      question: 'Это заказ?',
      by: { type: 'agent', name: 'Агент приёмки' },
    })
    // A new file of the same folder: the markup was written for other files.
    upload(`${LORA_ROOT}/3. Customs/Разметка/b.mp4`, 5192)
    await scan()
    expect((await groupOfPath(`${LORA_ROOT}/3. Customs/Разметка/b.mp4`)).group_id).toBe(group_id)
    expect((await groupView(group_id)).markup).toBeNull()
    const missing = await call(app, {
      method: 'GET',
      url: '/api/v1/lora/inbox?markup=missing&limit=200',
      as: owner,
    })
    expect(missing.json().items.map((group: { id: string }) => group.id)).toContain(group_id)
    expect((await mark(group_id, await agent(), await markupOf(group_id))).statusCode).toBe(200)
    const after = await call(app, {
      method: 'GET',
      url: '/api/v1/lora/inbox?markup=missing&limit=200',
      as: owner,
    })
    expect(after.json().items.map((group: { id: string }) => group.id)).not.toContain(group_id)
    const view = await groupView(group_id)
    expect(view.markup).toMatchObject({ sure: false, not_content: true })
    // A person's type: no question and not «не контент» any more.
    const typed = await call(app, {
      method: 'PATCH',
      url: `/api/v1/lora/inbox/groups/${group_id}`,
      as: owner,
      key: newKey(),
      ifMatch: view.version,
      body: { type: 'set' },
    })
    expect(typed.json().markup).toMatchObject({ sure: true, not_content: false, question: null })
    const cleared = await mark(group_id, owner, null, typed.json().version)
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(cleared.json().markup).toBeNull()
  })

  /** The 5-minute read of Hub, as the work `hub_orders` runs it: Hub's open orders are none. */
  const fiveMinuteRead = () => readOrders(h.db, freshHub, h.modelId, new AbortController().signal)
  const reportsOf = async (code: string) => {
    const { rows } = await h.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM hub_order_reports
       WHERE model_id = ${h.modelId}::uuid AND order_code = ${code}`)
    return rows[0]?.n ?? 0
  }
  const chooseOrder = async (group: string, code: string) => {
    const view = await groupView(group)
    return call(app, {
      method: 'PATCH',
      url: `/api/v1/lora/inbox/groups/${group}`,
      as: owner,
      key: newKey(),
      ifMatch: view.version,
      body: { order_id: code },
    })
  }
  const readyCustom = async (name: string, size: number) => {
    const path = `${LORA_ROOT}/3. Customs/${name}.mp4`
    upload(path, size)
    await scan()
    const { group_id, draft_id } = await groupOfPath(path)
    await fetchAll()
    await makeReady(draft_id)
    return group_id
  }

  it('an order Hub already closed takes the files waiting for it, and Hub hears nothing', async () => {
    const code = `K-${++codes}`
    fresh.set(code, {
      ...hubOrderOf(code, { brief: 'Зонт на балконе', duration: '2 минуты' }),
      pageLabel: 'lora-1',
      state: 'closed',
    })
    const group = await readyCustom('для закрытого заказа', 5201)
    const chosen = await chooseOrder(group, code)
    expect(chosen.statusCode, chosen.body).toBe(200)
    // The 5-minute read replaces Hub's orders: the closed one stays while a group points at it…
    await fiveMinuteRead()
    const orders = (await readHubOrders(h.db, h.modelId)).orders
    expect(orders.find((order) => order.code === code)?.state).toBe('closed')
    // …and is not an order in production.
    expect(orders.filter(inProduction).map((order) => order.code)).not.toContain(code)
    expect((await accept(group)).json()).toMatchObject({ how: 'delivery' })
    expect(await deliveries(code)).toEqual([{ part: 'video', files: 1 }])
    expect(await reportsOf(code)).toBe(0)
    // The order's card: what was ordered, closed in Hub, the delivery «заказ уже закрыт в Hub».
    const card = await call(app, {
      method: 'GET',
      url: `/api/v1/lora/hub-orders/${code}`,
      as: owner,
    })
    expect(card.json()).toMatchObject({
      status: { word: 'закрыт в Hub' },
      files: [expect.objectContaining({ report: expect.objectContaining({ state: 'closed' }) })],
    })
  })

  it('a cancelled order takes no file', async () => {
    const code = `K-${++codes}`
    fresh.set(code, {
      ...hubOrderOf(code, { brief: 'Отменённый заказ' }),
      pageLabel: 'lora-1',
      state: 'cancelled',
    })
    const group = await readyCustom('для отменённого заказа', 5202)
    expect((await chooseOrder(group, code)).statusCode).toBe(404)
  })

  it('an order closed in Hub between the choice and «Да, это K-…» is accepted the same way', async () => {
    const order = await newOrder({ brief: 'Фонарик в палатке', duration: '2 минуты' })
    const group = await readyCustom('фонарик для заказа', 5203)
    expect((await chooseOrder(group, order.id)).statusCode).toBe(200)
    fresh.set(order.id, {
      ...hubOrderOf(order.id, { brief: 'Фонарик в палатке', duration: '2 минуты' }),
      pageLabel: 'lora-1',
      state: 'given',
    })
    await fiveMinuteRead()
    expect((await accept(group)).json()).toMatchObject({ how: 'delivery' })
    expect(await deliveries(order.id)).toEqual([{ part: 'video', files: 1 }])
    expect(await reportsOf(order.id)).toBe(0)
  })

  it('a custom for a hub order is accepted as its delivery, and the hub hears of it', async () => {
    // The last read of the hub (package N): one order at the model, its card in a made-up chat.
    const hubOrder = {
      id: 9001,
      code: 'K-9001',
      pageLabel: null,
      platform: null,
      model: null,
      fan: null,
      buyer: 'fan_9001',
      card: { task: 'танец для хаба', wantsVideo: true },
      what: 'танец для хаба',
      deadlineOn: null,
      state: 'at_model',
      stateAt: '2026-11-01T09:00:00.000Z',
      stateNote: null,
      stateRef: null,
      telegramRefs: ['tg:7000000001/3/901'],
      contentopsRef: null,
      overdueDays: null,
      partsDone: [],
      openRevisions: 0,
      version: 1,
      createdAt: '2026-11-01T09:00:00.000Z',
      updatedAt: '2026-11-01T09:00:00.000Z',
      cardText: '📦 Описание заказа · K-9001',
      sourceText: null,
      messages: [],
    }
    await h.db.execute(sql`
      INSERT INTO hub_order_reads (model_id, read_at, orders)
      VALUES (${h.modelId}::uuid, now(), ${JSON.stringify([hubOrder])}::jsonb)
      ON CONFLICT (model_id) DO UPDATE SET orders = EXCLUDED.orders, read_at = now()`)
    // `.mp4`: the test's master of a `.mov` is registered as a photo (see `makeReady`).
    const path = `${LORA_ROOT}/3. Customs/Видео для хаба 9001.mp4`
    upload(path, 5401)
    await scan()
    const { group_id, draft_id } = await groupOfPath(path)
    await fetchAll()
    await makeReady(draft_id)
    const before = await groupView(group_id)
    const chosen = await call(app, {
      method: 'PATCH',
      url: `/api/v1/lora/inbox/groups/${group_id}`,
      as: owner,
      key: newKey(),
      ifMatch: before.version,
      body: { order_id: 'K-9001' },
    })
    expect(chosen.statusCode, chosen.body).toBe(200)
    expect(chosen.json()).toMatchObject({
      fields: { order_id: 'K-9001' },
      state: { kind: 'ready', note: { kind: 'order_part', order_id: 'K-9001' } },
    })
    const accepted = await accept(group_id)
    expect(accepted.statusCode, accepted.body).toBe(200)
    const item = (accepted.json() as { item_id: string; how: string }).item_id
    expect(accepted.json()).toMatchObject({ how: 'delivery' })
    const { rows } = await h.db.execute<{
      id: string
      code: string
      part: string
      state: string
      event: string
      ref: string | null
    }>(sql`
      SELECT d.id, d.order_code AS code, d.part, r.state, r.body ->> 'eventRef' AS event,
             r.body #>> '{message,telegramRef}' AS ref
        FROM hub_order_deliveries d
        JOIN hub_order_reports r ON r.model_id = d.model_id AND r.delivery_id = d.id
       WHERE d.model_id = ${h.modelId}::uuid AND d.order_code = 'K-9001'`)
    // The hub keeps the delivery by ContentOps' own id; the order's card is no evidence of it.
    expect(rows).toEqual([
      {
        id: expect.any(String),
        code: 'K-9001',
        part: 'video',
        state: 'pending',
        event: `contentops:delivery:${rows[0]?.id}`,
        ref: null,
      },
    ])
    // The custom's card names its hub order.
    const detail = await call(app, { method: 'GET', url: `/api/v1/lora/i/${item}`, as: owner })
    expect(detail.json()).toMatchObject({ hub_order: { code: 'K-9001', title: 'танец для хаба' } })
  })

  it('a folder that answers one card is one custom of parts, delivered as one video', async () => {
    // Лора, 25.10.2026: the reply to the card names the folder, not the files.
    const order = await newOrder({
      brief: 'Видео из 4 этапов, можно не одним дублем',
      line: {
        excerpt: 'Папка кастом>папка 4 видео',
        ref: 'tg:2627984998/3/9993',
        at: '2026-10-29T14:04:00Z',
      },
    })
    const folder = `${LORA_ROOT}/3. Customs/4 Видео`
    upload(`${folder}/Видео 25.10.2026, 6 17 30 PM.mp4`, 5201)
    upload(`${folder}/Видео 25.10.2026, 6 19 31 PM.mp4`, 5202)
    // The montage of the parts (the agent glued them, 04.11): the longest clip.
    upload(`${folder}/1027_sporty_5-05.mp4`, 5300)
    await scan()
    await fetchAll()
    const { rows: drafts } = await h.db.execute<{ id: string; group_id: string }>(sql`
      SELECT id, group_id FROM inbox_drafts WHERE path LIKE ${`${folder}/%`} ORDER BY path`)
    expect(new Set(drafts.map((draft) => draft.group_id)).size).toBe(1)
    const group = drafts[0]?.group_id as string
    expect(await orderRow(group)).toBe(order.id)
    for (const draft of drafts) await makeReady(draft.id)
    const accepted = await accept(group)
    expect(accepted.json()).toMatchObject({
      how: 'delivery',
      item_id: expect.stringMatching(/^CUS-/),
    })
    const { rows: files } = await h.db.execute<{ name: string; handle: string }>(sql`
      SELECT regexp_replace(d.path, '^.*/', '') AS name,
             ${handleSql('m')} AS handle
        FROM inbox_drafts d
        JOIN asset_versions v ON v.id = d.applied_version_id
        JOIN item_memberships m ON m.asset_id = v.asset_id AND m.kind = 'owned'
       WHERE d.group_id = ${group}::uuid ORDER BY m.role DESC, m.ordinal`)
    // The parts keep the order of the files: the stages as they were shot.
    expect(files).toEqual([
      { name: '1027_sporty_5-05.mp4', handle: 'master' },
      { name: 'Видео 25.10.2026, 6 17 30 PM.mp4', handle: 'clip01' },
      { name: 'Видео 25.10.2026, 6 19 31 PM.mp4', handle: 'clip02' },
    ])
    // One delivery of the video with its three files.
    expect(await deliveries(order.id)).toEqual([{ part: 'video', files: 3 }])
  })

  it('a photo that came with the video of an order without photos stays in the custom, no delivery', async () => {
    // Ари, заказ 1629: the video and a photo of the look before the shoot, in one folder.
    const order = await newOrder({
      brief: 'Душ в белой рубашке',
      duration: '5 минут',
      line: {
        excerpt: 'Папка кастом>папка душ рубашка',
        ref: 'tg:2627984998/3/9995',
        at: '2026-10-30T18:00:00Z',
      },
    })
    const folder = `${LORA_ROOT}/3. Customs/Душ рубашка`
    upload(`${folder}/IMG_1723.jpg`, 5401)
    upload(`${folder}/IMG_1733.mp4`, 5402)
    await scan()
    await fetchAll()
    const { rows: drafts } = await h.db.execute<{ id: string; group_id: string }>(sql`
      SELECT id, group_id FROM inbox_drafts WHERE path LIKE ${`${folder}/%`} ORDER BY path`)
    expect(new Set(drafts.map((draft) => draft.group_id)).size).toBe(1)
    const group = drafts[0]?.group_id as string
    expect(await orderRow(group)).toBe(order.id)
    for (const draft of drafts) await makeReady(draft.id)
    const accepted = await accept(group)
    expect(accepted.json()).toMatchObject({ how: 'delivery' })
    // The photo is a file of the custom all the same.
    const { rows: files } = await h.db.execute<{ handle: string }>(sql`
      SELECT ${handleSql('m')} AS handle
        FROM inbox_drafts d
        JOIN asset_versions v ON v.id = d.applied_version_id
        JOIN item_memberships m ON m.asset_id = v.asset_id AND m.kind = 'owned'
       WHERE d.group_id = ${group}::uuid ORDER BY m.role`)
    expect(files.map((file) => file.handle)).toEqual(['master', 'pic01'])
    expect(await deliveries(order.id)).toEqual([{ part: 'video', files: 1 }])
  })
})

describe('«Принять как есть» (SPEC §9.2)', () => {
  const life = (path: string) => `${LORA_ROOT}/6. Life/${path}`

  /** What `encode_master` leaves for a broken source: kept as a blob for «как есть», or not. */
  async function makeBroken(draftId: string, verdict: 'source_truncated' | 'unreadable') {
    const { rows } = await h.db.execute<{ sha: string }>(sql`
      SELECT encode(source_sha256, 'hex') AS sha FROM inbox_drafts WHERE id = ${draftId}::uuid`)
    const sha = rows[0]?.sha as string
    const kept = verdict !== 'unreadable'
    if (kept) {
      const staged = await store.staged(sha)
      if (!staged) throw new Error(`nothing staged for ${draftId}`)
      await registerBlob(h.db, store, {
        file: staged.path,
        sha256: sha,
        ext: staged.ext,
        mediaKind: 'video',
        owner: 'test:',
      })
    }
    const { rows: works } = await h.db.execute<{ id: string }>(sql`
      INSERT INTO work_operations (model_id, kind, work_key, state, finished_at, input_sha256, draft_id)
      VALUES (${h.modelId}::uuid, 'encode_master', ${`master:test:${draftId}`}, 'succeeded', now(),
              decode(${sha}, 'hex'), ${draftId}::uuid)
      RETURNING id`)
    await h.db.execute(sql`
      INSERT INTO master_checks (source_sha256, recipe_digest, work_id, attempt, decision, verdict, report)
      VALUES (decode(${sha}, 'hex'), 'test', ${works[0]?.id}::uuid, 1, ${kept ? 'encode' : null},
              ${verdict}, ${JSON.stringify({ acceptance: kept ? 'accept_as_is_only' : 'wait_replacement' })}::jsonb)`)
    if (kept) {
      await h.db.execute(sql`
        INSERT INTO rendition_generations (kind, recipe_digest, input_kind, input_sha256, state, ready_at)
        VALUES ('preview', 'test', 'source', decode(${sha}, 'hex'), 'ready', now())`)
    }
    await withActorTx(
      h.db,
      { actor: SYSTEM_ACTOR('test'), action: 'test', requestId: randomUUID() },
      (tx) =>
        tx.execute(sql`
          UPDATE inbox_drafts
             SET master_sha256 = ${kept ? sql`source_sha256` : sql`NULL`}, master_is_source = false,
                 master_verified_at = NULL, blocked_reason = 'master_failed',
                 error = ${`master: ${verdict}`}
           WHERE id = ${draftId}::uuid`),
    )
    await h.db.execute(sql`
      UPDATE work_operations SET state = 'cancelled', finished_at = now()
       WHERE draft_id = ${draftId}::uuid AND kind <> 'fetch' AND state = 'pending'`)
  }

  const group = (id: string) =>
    call(app, { method: 'GET', url: `/api/v1/lora/inbox/groups/${id}`, as: owner })

  it('a broken source that opens is accepted only by «Принять как есть»; an unreadable one waits', async () => {
    h.dropbox.tree.addFile(life('Битый/01.mp4'), 4100)
    h.dropbox.tree.addFile(life('Нечитаемый/01.mp4'), 4200)
    await scan()
    await fetchAll()
    const broken = await groupOfPath(life('Битый/01.mp4'))
    const unreadable = await groupOfPath(life('Нечитаемый/01.mp4'))
    await makeBroken(broken.draft_id, 'source_truncated')
    await makeBroken(unreadable.draft_id, 'unreadable')

    expect((await group(broken.group_id)).json().state).toEqual({
      kind: 'error',
      error: 'source_broken',
      detail: 'файл обрезан',
    })
    const plain = await accept(broken.group_id)
    expect(plain.statusCode).toBe(422)
    expect(plain.json().details).toMatchObject({ reason: 'master_failed' })
    const asIs = await accept(broken.group_id, newKey(), { as: 'default', as_is: true })
    expect(asIs.statusCode).toBe(200)
    const { rows } = await h.db.execute<{
      verified: boolean
      source: boolean
      outcome: string
    }>(sql`
      SELECT master_verified_at IS NOT NULL AS verified, master_is_source AS source, outcome
        FROM inbox_drafts WHERE id = ${broken.draft_id}::uuid`)
    expect(rows[0]).toEqual({ verified: true, source: true, outcome: 'new_item' })
    const { rows: journal } = await h.db.execute<{ after: [string, string][] }>(sql`
      SELECT after FROM action_log WHERE action = 'draft.accept'
       ORDER BY id DESC LIMIT 1`)
    expect(journal[0]?.after).toContainEqual(['Как есть', 'битый исходник: 1'])

    expect((await group(unreadable.group_id)).json().state).toEqual({
      kind: 'error',
      error: 'master_failed',
      detail: 'файл не читается — ждёт замены',
    })
    const refused = await accept(unreadable.group_id, newKey(), { as: 'default', as_is: true })
    expect(refused.statusCode).toBe(422)
    expect(refused.json().details).toMatchObject({ reason: 'master_failed' })
  })
})

describe('a fetch that gave up (SPEC §6.1)', () => {
  it('shows ▲ «Не скачался» with the answer, and «Повторить» fetches again', async () => {
    const path = `${LORA_ROOT}/6. Life/Недокачан/01.jpg`
    h.dropbox.tree.addFile(path, 2700)
    await scan()
    const { group_id, draft_id } = await groupOfPath(path)
    // The source kept answering 500 and the runner spent the attempts.
    await h.db.execute(sql`
      UPDATE work_operations
         SET state = 'failed', finished_at = now(), failure_kind = 'transient',
             error_code = 'transient', error_text = '500  file IO failure'
       WHERE kind = 'fetch' AND state = 'pending'
         AND source_revision_id = (SELECT source_revision_id FROM inbox_drafts WHERE id = ${draft_id}::uuid)`)
    const view = await call(app, {
      method: 'GET',
      url: `/api/v1/lora/inbox/groups/${group_id}`,
      as: owner,
    })
    expect(view.json().state).toEqual({
      kind: 'error',
      error: 'fetch_failed',
      detail: 'источник ответил: 500 file IO failure',
    })
    const retried = await call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${group_id}:retry`,
      as: owner,
      key: newKey(),
    })
    expect(retried.statusCode).toBe(200)
    await fetchAll()
    const { rows } = await h.db.execute<{ fetched: boolean }>(sql`
      SELECT source_sha256 IS NOT NULL AS fetched FROM inbox_drafts WHERE id = ${draft_id}::uuid`)
    expect(rows[0]?.fetched).toBe(true)
  })
})

describe('a media work that gave up (SPEC §6.1)', () => {
  it('shows ▲ with its error instead of «готовится» for good, and «Повторить» runs it again', async () => {
    const path = `${LORA_ROOT}/6. Life/Не собрался/01.jpg`
    h.dropbox.tree.addFile(path, 2750)
    await scan()
    await fetchAll()
    const { group_id, draft_id } = await groupOfPath(path)
    // The decode kept failing with no verdict and the runner spent the attempts.
    await h.db.execute(sql`
      UPDATE work_operations
         SET state = 'failed', finished_at = now(), failure_kind = 'transient',
             error_code = 'transient', error_text = 'vips:  out of memory'
       WHERE kind = 'derive_image' AND draft_id = ${draft_id}::uuid`)
    const view = () =>
      call(app, { method: 'GET', url: `/api/v1/lora/inbox/groups/${group_id}`, as: owner })
    expect((await view()).json().state).toEqual({
      kind: 'error',
      error: 'master_failed',
      detail: 'обработка не удалась: vips: out of memory',
    })
    const retried = await call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${group_id}:retry`,
      as: owner,
      key: newKey(),
    })
    expect(retried.statusCode).toBe(200)
    const { rows } = await h.db.execute<{ state: string }>(sql`
      SELECT state FROM work_operations
       WHERE kind = 'derive_image' AND draft_id = ${draft_id}::uuid
       ORDER BY created_at DESC LIMIT 1`)
    expect(rows[0]?.state).toBe('pending')
    expect((await view()).json().state.kind).not.toBe('error')
  })
})

describe('staging (SPEC §9.1)', () => {
  it('a staged source goes once its master is registered and no media work needs it', async () => {
    const path = `${LORA_ROOT}/6. Life/Чистка/01.jpg`
    h.dropbox.tree.addFile(path, 2700)
    await scan()
    await fetchAll()
    const { draft_id } = await groupOfPath(path)
    const { rows } = await h.db.execute<{ sha: string }>(sql`
      SELECT encode(source_sha256, 'hex') AS sha FROM inbox_drafts WHERE id = ${draft_id}::uuid`)
    const sha = rows[0]?.sha as string
    expect(await sweepStaging(h.db, store)).not.toContain(sha)
    expect(await store.staged(sha)).not.toBeNull()
    await makeReady(draft_id)
    expect(await sweepStaging(h.db, store)).toContain(sha)
    expect(await store.staged(sha)).toBeNull()
  })
})

describe('«Скачать исходник» (SPEC §6.1, schema §9.2)', () => {
  const download = (group: string) =>
    call(app, {
      method: 'POST',
      url: `/api/v1/lora/inbox/groups/${group}/downloads`,
      as: owner,
      key: newKey(),
    })

  it('one file: ready at once, bytes by X-Accel, the journal says who', async () => {
    const path = `${LORA_ROOT}/6. Life/Один/01.jpg`
    h.dropbox.tree.addFile(path, 2900)
    await scan()
    const { group_id } = await groupOfPath(path)
    const early = await download(group_id)
    expect(early.json()).toMatchObject({
      code: 'accept_blocked',
      details: { reason: 'not_fetched' },
    })
    await fetchAll()
    const answer = await download(group_id)
    expect(answer.statusCode).toBe(200)
    expect(answer.json()).toMatchObject({ kind: 'ready', file_name: '01.jpg', size_bytes: 2900 })
    const file = await call(app, { method: 'GET', url: answer.json().download_url, as: owner })
    expect(file.statusCode).toBe(200)
    expect(String(file.headers['x-accel-redirect'])).toMatch(/^\/_accel\/tmp\/staging\//)
    expect(String(file.headers['content-disposition'])).toContain('01.jpg')
    const { rows } = await h.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM action_log
       WHERE action = 'inbox.download' AND subject_id = ${group_id}::uuid AND entry_kind = 'action'`)
    expect(rows[0]?.n).toBe(2 - 1)
    const { rows: receipts } = await h.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM download_receipts`,
    )
    expect(receipts[0]?.n).toBe(0)
  })

  it('several files: one ZIP by an operation', async () => {
    h.dropbox.tree.addFile(`${LORA_ROOT}/6. Life/Два/01.jpg`, 2100)
    h.dropbox.tree.addFile(`${LORA_ROOT}/6. Life/Два/02.jpg`, 2200)
    await scan()
    await fetchAll()
    const { group_id } = await groupOfPath(`${LORA_ROOT}/6. Life/Два/01.jpg`)
    const answer = await download(group_id)
    expect(answer.json()).toMatchObject({ kind: 'operation' })
    const [zip] = await drain(h.db, ['export'], { export: draftZipExport(store, undefined) })
    expect(zip?.state).toBe('succeeded')
    const operation = await call(app, { method: 'GET', url: answer.json().status_url, as: owner })
    expect(operation.json()).toMatchObject({ kind: 'source_zip', state: 'done' })
    const url = operation.json().result.download_url as string
    const file = await call(app, { method: 'GET', url, as: owner })
    expect(file.statusCode).toBe(200)
    expect(String(file.headers['x-accel-redirect'])).toMatch(/^\/_accel\/tmp\/exports\//)
  })
})

describe('◆ decisions without their case', () => {
  it('say so instead of 501', async () => {
    const { group_id } = await groupOfPath(`${LORA_ROOT}/6. Life/Два/01.jpg`)
    const decide = (body: object) =>
      call(app, {
        method: 'POST',
        url: `/api/v1/lora/inbox/groups/${group_id}:decide`,
        as: owner,
        key: newKey(),
        body,
      })
    expect((await decide({ decision: 'number_taken', keep: true })).json().details).toMatchObject({
      reason: 'no_dispute',
    })
    expect((await decide({ decision: 'split_archive', split: true })).json().details).toMatchObject(
      {
        reason: 'no_archive',
      },
    )
    expect(
      (await decide({ decision: 'substitute_montage', substitute: true })).json().details,
    ).toMatchObject({ reason: 'no_plan_row' })
  })
})

describe('a tree a Telegram mirror fills (SPEC §6.1, §6.3–6.4)', () => {
  const pack = `${LORA_ROOT}/1. PPV/PPV-018 Белая майка, масло`
  const name = (role: string) => `${pack}/PPV-018_white-tank_${role}`

  const asTest = (query: ReturnType<typeof sql>) =>
    withActorTx(
      h.db,
      { actor: SYSTEM_ACTOR('test'), action: 'test', requestId: randomUUID() },
      (tx) => tx.execute(query),
    )

  beforeAll(async () => {
    // The legacy pass has reserved PPV up to 017: the counter gives 018 next.
    await asTest(sql`
      UPDATE id_counters SET legacy_reserved_at = now(), next_number = 18
       WHERE model_id = ${h.modelId}::uuid AND type = 'PPV'`)
  })

  async function readyGroup(path: string) {
    const { group_id } = await groupOfPath(path)
    const { rows } = await h.db.execute<{ id: string }>(sql`
      SELECT id FROM inbox_drafts WHERE group_id = ${group_id}::uuid AND state <> 'resolved'`)
    for (const row of rows) await makeReady(row.id)
    return group_id
  }

  it('a pack keeps the number of its name; the export names give roles, numbers and order', async () => {
    // The teaser is the larger file: the name wins over the size.
    h.dropbox.tree.addFile(name('master__2m26s.mp4'), 5300)
    h.dropbox.tree.addFile(name('teaser__0m14s.mp4'), 9300)
    h.dropbox.tree.addFile(name('pic02.jpg'), 2302)
    h.dropbox.tree.addFile(name('pic01.jpg'), 2301)
    // A copy of the teaser for the editors: its own group until the pack is accepted.
    const copy = `${LORA_ROOT}/7. Монтажи/Агент/PPV-018/PPV-018_white-tank_teaser__0m14s.mp4`
    h.dropbox.tree.addFile(copy, h.dropbox.tree.get(name('teaser__0m14s.mp4'))?.bytes as Buffer)
    await scan()
    await fetchAll()
    const group = await readyGroup(name('pic01.jpg'))
    const { rows: proposed } = await h.db.execute<{ title: string; pack: unknown }>(sql`
      SELECT proposed_title AS title, evidence -> 'pack' AS pack FROM inbox_groups
       WHERE id = ${group}::uuid`)
    expect(proposed[0]).toEqual({ title: 'Белая майка, масло', pack: { type: 'PPV', number: 18 } })
    const response = await accept(group)
    expect(response.statusCode).toBe(200)
    expect(response.json().item_id).toBe('PPV-018')
    expect(await counter('PPV')).toBe(19)
    const { rows } = await h.db.execute<{ file: string; role: string; ordinal: number | null }>(sql`
      SELECT regexp_replace(d.path, '^.*_white-tank_', '') AS file, m.role, m.ordinal
        FROM inbox_drafts d
        JOIN asset_versions v ON v.id = d.applied_version_id
        JOIN item_memberships m ON m.asset_id = v.asset_id
       WHERE d.group_id = ${group}::uuid ORDER BY m.display_position`)
    expect(rows).toEqual([
      { file: 'master__2m26s.mp4', role: 'master', ordinal: null },
      { file: 'teaser__0m14s.mp4', role: 'teaser', ordinal: null },
      { file: 'pic01.jpg', role: 'pic', ordinal: 1 },
      { file: 'pic02.jpg', role: 'pic', ordinal: 2 },
    ])
    const { rows: copies } = await h.db.execute<{ outcome: string; type: string }>(sql`
      SELECT d.outcome, g.proposed_type AS type FROM inbox_drafts d
        JOIN inbox_groups g ON g.id = d.group_id WHERE d.path = ${copy}`)
    expect(copies).toEqual([{ outcome: 'alias', type: 'PPV' }])
  })

  it('a pack whose number the counter already gave gets the next one, and the journal says so', async () => {
    const taken = `${LORA_ROOT}/1. PPV/PPV-005 Повтор номера`
    h.dropbox.tree.addFile(`${taken}/PPV-005_again_master__1m00s.mp4`, 5400)
    await scan()
    await fetchAll()
    const group = await readyGroup(`${taken}/PPV-005_again_master__1m00s.mp4`)
    const response = await accept(group)
    expect(response.json().item_id).toBe('PPV-019')
    const { rows } = await h.db.execute<{ after: [string, string][] }>(sql`
      SELECT after FROM action_log WHERE action = 'draft.accept' AND subject_label = 'PPV-019'`)
    expect(rows[0]?.after).toContainEqual(['Номер из имени', 'PPV-005 занят'])
  })

  it('a twin without an export name takes the role its named twin gives', async () => {
    const day = `${LORA_ROOT}/1. PPV/PPV-020 Двойник`
    h.dropbox.tree.addFile(`${day}/PPV-020_twin_teaser__0m14s.mp4`, 9500)
    h.dropbox.tree.addFile(
      `${day}/IMG_0001.mp4`,
      h.dropbox.tree.get(`${day}/PPV-020_twin_teaser__0m14s.mp4`)?.bytes as Buffer,
    )
    h.dropbox.tree.addFile(`${day}/IMG_0002.mp4`, 5500)
    await scan()
    await fetchAll()
    const group = await readyGroup(`${day}/IMG_0002.mp4`)
    expect((await accept(group)).json().item_id).toBe('PPV-020')
    const { rows } = await h.db.execute<{ size: string; role: string }>(sql`
      SELECT d.byte_size AS size, m.role FROM inbox_drafts d
        JOIN asset_versions v ON v.id = d.applied_version_id
        JOIN item_memberships m ON m.asset_id = v.asset_id
       WHERE d.group_id = ${group}::uuid AND d.outcome = 'new_item' ORDER BY m.role`)
    // By size alone the larger teaser would have been the master.
    expect(rows).toEqual([
      { size: '5500', role: 'master' },
      { size: '9500', role: 'teaser' },
    ])
  })

  it('not content gets no draft; day folders, takes and montages group as the import does', async () => {
    await asTest(sql`
      INSERT INTO policy_settings (model_id, key, value)
      VALUES (${h.modelId}::uuid, 'legacy.not_content', '{"paths": ["_тест-заливки"]}'::jsonb)`)
    const files = {
      card: `${LORA_ROOT}/3. Customs/карточки и рефы заказов/03.11.26_3033.jpg`,
      listed: `${LORA_ROOT}/_тест-заливки/SXT-003_01_pic01.jpg`,
      takeOne: `${LORA_ROOT}/2. FYP/01.11.26/IMG_0110.mp4`,
      takeTwo: `${LORA_ROOT}/2. FYP/01.11.26/IMG_0128.mp4`,
      montage: `${LORA_ROOT}/7. Монтажи/Алиса/Ari 02.mp4`,
      dm: `${LORA_ROOT}/8. Other/личка/02.11.26/227295.jpg`,
    }
    for (const [index, path] of Object.values(files).entries()) {
      h.dropbox.tree.addFile(path, 4100 + index)
    }
    await scan()
    const { rows } = await h.db.execute<{
      path: string
      type: string | null
      purpose: string | null
      title: string | null
      grouping: string
    }>(sql`
      SELECT d.path, g.proposed_type AS type, g.proposed_purpose AS purpose,
             g.proposed_title AS title, g.grouping
        FROM inbox_drafts d JOIN inbox_groups g ON g.id = d.group_id
       WHERE d.path = ANY (${sql.param(Object.values(files))}::text[]) ORDER BY d.path`)
    expect(rows).toEqual([
      { path: files.takeOne, type: 'RAW', purpose: 'fyp', title: '01.11.26', grouping: 'folder' },
      { path: files.takeTwo, type: 'RAW', purpose: 'fyp', title: '01.11.26', grouping: 'folder' },
      { path: files.montage, type: 'FYP', purpose: null, title: 'Ari 02', grouping: 'single' },
      { path: files.dm, type: null, purpose: null, title: '02.11.26', grouping: 'folder' },
    ])
  })
})
