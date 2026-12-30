import { randomBytes } from 'node:crypto'
import { enqueueWork, type values } from '@contentops/db'
import { digested } from '@contentops/media'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCatalogItems } from '../testing/catalog-factory'
import { type TestServer, testServer } from '../testing/server'
import { collectGenerations } from './collector'
import { activatePipelineVersion, createMediaEnv, type MediaEnv, pipelineRecipes } from './pipeline'
import { enqueueRebuilds, REBUILD_PRIORITY, rebuildKey } from './rebuild'
import { activateGeneration, bindGenerations } from './renditions'
import { shaBytes } from './storage'
import { registerBlob } from './storage-ops'
import { modelId, systemTx, tempFile } from './testing'

/**
 * The background rebuild (SPEC §9.1): a master whose previews are of a recipe that no longer
 * applies to it gets one `derive_video`; an SDR master on its recipes gets none; a repeat puts
 * nothing. HDR previews moved to their own recipes on 17.11.2026 (SPEC §9.3).
 */

let server: TestServer
let env: MediaEnv
let lora: string
let ordinal = 100

const FAKE_VERSIONS = {
  ffmpeg: 'n8.1.2-test',
  ffprobe: 'n8.1.2-test',
  svtav1: 'v4.2.0-test',
  libvips: '8.16.1',
  sharp: '0.34.2',
  libheif: null,
  libde265: null,
  libwebp: null,
  phash: 'sharp-phash@2.2.0',
}

type VideoKind = 'preview' | 'poster' | 'thumb320' | 'thumb640' | 'frames'
const KINDS: VideoKind[] = ['preview', 'poster', 'thumb320', 'thumb640', 'frames']

/** A present video master held by an accepted object, its probe row and its active previews. */
async function master(input: { hdr: boolean; recipes: 'sdr' | 'hdr' }): Promise<Buffer> {
  const file = await tempFile(`a master video ${randomBytes(8).toString('hex')}`, 'file.mp4')
  await registerBlob(server.db, server.store, {
    file: file.path,
    sha256: file.sha256,
    ext: 'mp4',
    mediaKind: 'video',
    owner: 'worker:test:1',
  })
  const sha = shaBytes(file.sha256)
  ordinal += 1
  await createCatalogItems(server.db, 'lora', [
    {
      type: 'ppv',
      number: ordinal,
      title: 'Тестовый ролик',
      titleEn: 'test clip',
      files: [{ role: 'master', durationS: 60, sha256: [sha], width: 1080, height: 1920 }],
    },
  ])
  await server.db.execute(sql`
    INSERT INTO blob_probes (sha256, kind, recipe_digest, is_hdr, raw)
    VALUES (${sha}, 'ffprobe', ${env.recipes.probeVideo.digest}, ${input.hdr}, '{}'::jsonb)`)
  const recipes = input.recipes === 'hdr' ? env.recipes.videoHdr : env.recipes.video
  for (const kind of KINDS) await generation(sha, kind, recipes[kind].digest)
  return sha
}

async function generation(sha: Buffer, kind: values.RenditionKind, digest: string) {
  const { rows } = await server.db.execute<{ id: string }>(sql`
    INSERT INTO rendition_generations (
      master_sha256, kind, recipe_digest, input_kind, input_sha256, state, ready_at
    ) VALUES (${sha}, ${kind}, ${digest}, 'master', ${sha}, 'ready', now())
    RETURNING id`)
  const id = rows[0]?.id as string
  await systemTx(server.db, (tx) => activateGeneration(tx, id))
  return id
}

async function rebuilds(sha: Buffer) {
  const { rows } = await server.db.execute<{ work_key: string; priority: number }>(sql`
    SELECT work_key, priority FROM work_operations
     WHERE kind = 'derive_video' AND input_sha256 = ${sha}`)
  return rows
}

async function active(sha: Buffer, kind: VideoKind) {
  const { rows } = await server.db.execute<{ recipe_digest: string }>(sql`
    SELECT recipe_digest FROM rendition_generations
     WHERE master_sha256 = ${sha} AND kind = ${kind} AND is_active`)
  return rows.map((r) => r.recipe_digest)
}

beforeAll(async () => {
  server = await testServer()
  lora = await modelId(server.db, 'lora')
  env = await createMediaEnv({
    db: server.db,
    store: server.store,
    lp: 4,
    owner: 'worker-video:test',
    log: () => {},
    versions: FAKE_VERSIONS,
  })
})
afterAll(() => server.close())

describe('rebuild of renditions by the current recipes', () => {
  it('an HDR master on the old recipes gets one work; SDR and rebuilt ones get none', async () => {
    const stale = await master({ hdr: true, recipes: 'sdr' })
    const sdr = await master({ hdr: false, recipes: 'sdr' })
    const rebuilt = await master({ hdr: true, recipes: 'hdr' })

    expect(await enqueueRebuilds(server.db, env)).toBe(1)
    expect(await rebuilds(stale)).toEqual([
      {
        work_key: rebuildKey(env.pipelineVersion, stale.toString('hex')),
        priority: REBUILD_PRIORITY,
      },
    ])
    expect(await rebuilds(sdr)).toEqual([])
    expect(await rebuilds(rebuilt)).toEqual([])

    // A restart puts nothing twice, also once the work is finished or failed.
    expect(await enqueueRebuilds(server.db, env)).toBe(0)
    await server.db.execute(sql`
      UPDATE work_operations SET state = 'failed', finished_at = now()
       WHERE kind = 'derive_video' AND input_sha256 = ${stale}`)
    expect(await enqueueRebuilds(server.db, env)).toBe(0)
  })

  it('leaves bytes with an unfinished derive to it and keeps to the batch', async () => {
    const busy = await master({ hdr: true, recipes: 'sdr' })
    await enqueueWork(server.db, {
      modelId: lora,
      kind: 'derive_video',
      workKey: `derive:${busy.toString('hex')}:intake`,
      inputSha256: busy,
      priority: 10,
    })
    const a = await master({ hdr: true, recipes: 'sdr' })
    const b = await master({ hdr: true, recipes: 'sdr' })
    expect(await enqueueRebuilds(server.db, env, 1)).toBe(1)
    expect(await enqueueRebuilds(server.db, env, 1)).toBe(0)
    await server.db.execute(sql`
      UPDATE work_operations SET state = 'succeeded', finished_at = now()
       WHERE kind = 'derive_video' AND work_key LIKE 'rebuild:%'`)
    expect(await enqueueRebuilds(server.db, env, 1)).toBe(1)
    expect((await rebuilds(a)).length + (await rebuilds(b)).length).toBe(2)
    expect((await rebuilds(busy)).map((w) => w.work_key)).toEqual([
      `derive:${busy.toString('hex')}:intake`,
    ])
  })

  it('a new generation by the applying recipe replaces the old one as the active', async () => {
    const sha = await master({ hdr: true, recipes: 'sdr' })
    const { rows } = await server.db.execute<{ id: string }>(sql`
      SELECT id FROM rendition_generations WHERE master_sha256 = ${sha} AND kind = 'preview'`)
    const old = rows[0]?.id as string
    const fresh = await generation(sha, 'preview', env.recipes.videoHdr.preview.digest)
    expect(await active(sha, 'preview')).toEqual([env.recipes.videoHdr.preview.digest])
    expect(await active(sha, 'poster')).toEqual([env.recipes.video.poster.digest])
    // A late bind of an older build never undoes the rebuild.
    await systemTx(server.db, (tx) => bindGenerations(tx, sha, sha))
    expect(await active(sha, 'preview')).toEqual([env.recipes.videoHdr.preview.digest])
    // The old one goes once the new one has served a day; the SDR-recipe poster stays.
    expect((await collectGenerations(server.db, server.store)).evicted).toEqual([])
    await server.db.execute(sql`
      UPDATE rendition_generations SET ready_at = now() - interval '25 hours'
       WHERE id = ${fresh}::uuid`)
    expect((await collectGenerations(server.db, server.store)).evicted).toEqual([old])
  })

  it('queues a rebuild when a live master has evicted or missing required renditions, unless intake derive is in flight', async () => {
    // Drain any stale masters left by earlier tests in this file.
    await enqueueRebuilds(server.db, env)

    const missing = await master({ hdr: false, recipes: 'sdr' })
    await server.db.execute(sql`
      UPDATE rendition_generations SET state = 'evicted', is_active = false
       WHERE master_sha256 = ${missing} AND kind IN ('frames', 'poster')`)

    const inFlight = await master({ hdr: false, recipes: 'sdr' })
    const rawSource = randomBytes(32)
    await server.db.execute(sql`
      UPDATE rendition_generations SET state = 'evicted', is_active = false
       WHERE master_sha256 = ${inFlight} AND kind = 'frames'`)
    await systemTx(server.db, async (tx) => {
      const { rows: src } = await tx.execute<{ id: string }>(sql`
        INSERT INTO sources (model_id, kind, label, read_only, enabled)
        VALUES (${lora}::uuid, 'web_upload', 'Rebuild Source', false, true)
        RETURNING id`)
      const { rows: obj } = await tx.execute<{ id: string }>(sql`
        INSERT INTO source_objects (model_id, source_id, resource_id, current_path, current_name)
        VALUES (${lora}::uuid, ${src[0]?.id}::uuid, 'rebuild-obj', '/clip.mp4', 'clip.mp4')
        RETURNING id`)
      const { rows: rev } = await tx.execute<{ id: string }>(sql`
        INSERT INTO source_revisions (model_id, source_object_id, sequence_no, byte_size)
        VALUES (${lora}::uuid, ${obj[0]?.id}::uuid, 1, 100)
        RETURNING id`)
      const { rows: grp } = await tx.execute<{ id: string }>(sql`
        INSERT INTO inbox_groups (model_id, source_id, group_key, grouping, evidence)
        VALUES (${lora}::uuid, ${src[0]?.id}::uuid, ${`rebuild-src:${rawSource.toString('hex').slice(0, 8)}`}, 'single', '{}'::jsonb)
        RETURNING id`)
      await tx.execute(sql`
        INSERT INTO inbox_drafts (model_id, group_id, source_revision_id, origin, state, byte_size,
                                  path, source_sha256, master_sha256, master_verified_at)
        VALUES (${lora}::uuid, ${grp[0]?.id}::uuid, ${rev[0]?.id}::uuid, 'disk_scan', 'processing',
                100, '/clip.mp4', ${rawSource}, ${inFlight}, now())`)
    })
    await enqueueWork(server.db, {
      modelId: lora,
      kind: 'derive_video',
      workKey: `derive:${rawSource.toString('hex')}:intake-src`,
      inputSha256: rawSource,
      priority: 10,
    })

    expect(await enqueueRebuilds(server.db, env)).toBe(1)
    expect(await rebuilds(missing)).toEqual([
      {
        work_key: rebuildKey(env.pipelineVersion, missing.toString('hex')),
        priority: REBUILD_PRIORITY,
      },
    ])
    expect(await rebuilds(inFlight)).toEqual([])
  })

  // Last: it moves the current version on from `env`.
  it('a newer tool alone rebuilds nothing, a new profile rebuilds its kind', async () => {
    const sha = await master({ hdr: false, recipes: 'sdr' })
    const versions = { ...FAKE_VERSIONS, ffmpeg: 'n9.1-test', libvips: '8.19.0', sharp: '0.35.6' }
    const start = () =>
      createMediaEnv({
        db: server.db,
        store: server.store,
        lp: 4,
        owner: 'worker-video:test',
        log: () => {},
        versions,
      })
    const newer = await start()
    expect(newer.pipelineVersion).not.toBe(env.pipelineVersion)
    expect(newer.recipes.master.digest).not.toBe(env.recipes.master.digest)
    for (const kind of KINDS) {
      expect(newer.recipes.video[kind].digest).toBe(env.recipes.video[kind].digest)
      expect(newer.recipes.videoHdr[kind].digest).toBe(env.recipes.videoHdr[kind].digest)
    }
    expect(newer.recipes.platform.kept.digest).toBe(env.recipes.platform.kept.digest)
    expect((await start()).recipes, 'the next role of the image').toEqual(newer.recipes)
    await enqueueRebuilds(server.db, newer)
    expect(await rebuilds(sha)).toEqual([])

    const own = pipelineRecipes(versions, 4)
    const profile = { revision: 2 }
    own.video.poster = digested({ ...own.video.poster.recipe, profile })
    const changed = await activatePipelineVersion(server.db, versions, own)
    expect(changed.recipes.video.poster.digest).toBe(own.video.poster.digest)
    expect(changed.recipes.video.preview.digest).toBe(env.recipes.video.preview.digest)
    await enqueueRebuilds(server.db, {
      pipelineVersion: changed.version,
      recipes: changed.recipes,
    })
    expect((await rebuilds(sha)).map((w) => w.work_key)).toEqual([
      rebuildKey(changed.version, sha.toString('hex')),
    ])
  })
})
