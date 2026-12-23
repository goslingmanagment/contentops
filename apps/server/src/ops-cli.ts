import { rm, stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { createDb, createPool, type Db, SYSTEM_ACTOR, withActorTx } from '@contentops/db'
import { detectToolVersions } from '@contentops/media'
import { sql } from 'drizzle-orm'
import { ANNOTATION_USAGE, annotationCli } from './annotation/ops'
import { loadConfig } from './config'
import { enqueueHistoryPass } from './hub/match/auto'
import { enqueueFreeze, freezeRegister } from './intake/freeze'
import { videoCopiesReport } from './intake/video-copies'
import { importReportMarkdown } from './legacy/export'
import { claimsCommand } from './legacy/materialize'
import { releaseMarkdown, releaseReport } from './legacy/release'
import { BlobStore } from './media/storage'
import { purgeBlob, reconcileStorage } from './media/storage-ops'
import { renderForTest, stageForTest } from './media/test-runs'
import { enqueueVideoPrints } from './media/work/print'
import { enqueueVerifyBlobs, type VerifyReport } from './media/work/verify-blobs'
import {
  opsAgent,
  opsCloseHubPerson,
  opsContractor,
  opsCustomCopies,
  opsGrant,
  opsHubAgent,
  opsPerson,
  opsPolicy,
  opsSwitch,
} from './ops-owner'
import { megaDedupe } from './originals/dedupe'
import { opsHostAgent } from './originals/host-agent'
import { RcloneTransport } from './originals/rclone'
import { seedOriginals } from './originals/seed'
import { originalsStatus } from './originals/status'
import { enqueueOriginals, setOriginalsSwitch } from './originals/work'
import { smokeSetup } from './smoke/setup'

/**
 * Owner's storage commands (SPEC §9.1, schema §5 «Удаление байтов»), run inside the stack:
 *
 *   docker compose exec worker node dist/ops.js verify-blobs [--wait]
 *   docker compose exec worker node dist/ops.js purge-blobs --report <work id> [--yes]
 *   docker compose exec worker node dist/ops.js purge-blobs --only <sha256> [--yes]
 *
 * `verify-blobs` puts a run for the `worker` role and, with `--wait`, prints its report.
 * `purge-blobs` removes the unreferenced blobs a finished report lists; each one is checked
 * again under its row lock before and after the file goes. Without `--yes` it only lists.
 * `--only` (repeatable) removes just the named files, without a report: a personal document
 * that came in by mistake and is already rejected; one still referenced stays.
 * `stage` and `render` are test runs before intake (`media/test-runs.ts`).
 *
 * The snapshot of stage 3 (SPEC §6.3, `intake/freeze.ts`), only by this command:
 *
 *   docker compose exec worker node dist/ops.js freeze <model> <source label> [date] [--wait]
 *   docker compose exec -T worker node dist/ops.js freeze-export <model> [date] > register.jsonl
 *
 * `freeze` puts the work `scan:freeze:<date>` (the model's today by default; a repeat finds the
 * same work). `freeze-export` prints the register of a finished snapshot as JSON lines.
 *
 * The legacy import itself runs by the API and the CLI (`contentops import plan|parse`); its
 * report as Markdown, for the owner to read, only by this command and never into git — it
 * holds the real names of the disk:
 *
 *   docker compose exec -T worker node dist/ops.js import-report <model> [plan|reconcile|<work>] > x.md
 *
 * The claims of old names that an alias missed (SPEC §6.3: before 05.11.2026 a file resolved as
 * an alias placed none of its `used*`): the alias paths and the placements again, idempotent;
 * without `--yes` it prints what it would write and changes nothing:
 *
 *   docker compose exec -T worker node dist/ops.js claims <model> [--yes]
 *
 * «Можно освобождать» (PLAN этап 7, 9а; SPEC §12.2): the roots of the old disk whose copy may be
 * unpinned in the Я.Диск client — every file decided by the rule of the originals (SPEC §9.4) — with
 * every file, its bytes in the copy and its proven blobs. It only reads; also out of git:
 *
 *   docker compose exec -T worker node dist/ops.js release-report <model> > release.md
 *
 * Pairs «похоже на ролик» among the accepted videos of a model (SPEC §6.2): the copies an
 * earlier intake took as objects of their own, the closest first, with their paths; `--min` —
 * the similarity in percent (else `video_suggest_threshold`, else 85). It only reads; `--yes`
 * also puts the prints still missing (`video_print`, the lowest priority) — `worker-video`
 * puts them by itself on start, this is for a print that failed:
 *
 *   docker compose exec -T worker node dist/ops.js video-copies <model> [--min 85] [--yes]
 *
 * «Копии кастомов» (SPEC §6.2): the signals for copies of a custom outside its section that the
 * catalog held before the signal existed; idempotent, a repeat raises nothing new:
 *
 *   docker compose exec -T worker node dist/ops.js custom-copies --model ari
 *
 * The history pass of the Fansly pages with «Автосверка» on, again after a batch of the library
 * (SPEC §7; stages 7, 9a and «Старый формат» 9b) — one `hub_history` work per page:
 *
 *   docker compose exec worker node dist/ops.js hub-history <model> [page]
 *
 * The smoke checks of stage 6 (`ops/smoke.sh`, `smoke/setup.ts`): the model `smoke`, its
 * contractor and the smoke agent; `--token` prints a new token of the agent once:
 *
 *   docker compose exec -T worker node dist/ops.js smoke-setup [--token]
 *
 * What «Агенты и токены» and «Интеграции» do, from the VM shell (`ops-owner.ts`): an agent
 * (manager or reader) by its name with its models and, with `--token`, a new token printed
 * once; the switches of an integration by its id:
 *
 *   docker compose exec -T worker node dist/ops.js agent <name> --role manager --models lora [--token]
 *   docker compose exec -T worker node dist/ops.js switch ydisk.lora scan=on
 *
 * A contractor of a model, as «Модели и страницы» adds one (owner only on the screen): the
 * recipient «Подготовить передачу» needs:
 *
 *   docker compose exec -T worker node dist/ops.js contractor "<имя>" --model lora --channel twitter
 *
 * The cloud markup (SPEC §8.3, PLAN 8а; `annotation/ops.ts`, ops/README.md «Разметка ИИ»):
 * consent, budget, limits, routes, switches; the markup by routes and the measurement as works
 * of `worker`; the measurement's report as Markdown, out of git:
 *
 *   docker compose exec -T worker node dist/ops.js annotation status --model ari
 *   docker compose exec -T worker node dist/ops.js annotation probe ari PPV-012 --with openai:<model>
 *   docker compose exec -T worker node dist/ops.js annotation report ari --probe > probe.md
 *
 * Where the originals live besides the PC (SPEC §9.4, ops/README.md «Оригиналы: два места»): the
 * ledger from tonight's files — the origins from the database, the copies in MEGA from its listing
 * and the night's check, Ari's manifest — idempotent; without `--yes` it counts what it would write.
 * `status` — the rule's counts per model (originals, reliable, decided, releasable):
 *
 *   docker compose exec -T worker node dist/ops.js originals seed lora --mega /host/originals/mega-lora-yadisk.json --checks /host/originals/verify [--yes]
 *   docker compose exec -T worker node dist/ops.js originals seed ari --manifest /host/originals/ari-manifest.tsv [--yes]
 *   docker compose exec -T worker node dist/ops.js originals status [lora]
 *
 * The agent of the PC: its token asks what the copy of Я.Диск and `E:\Ari` may free
 * (`admin.originalsRelease`, `ops/winpc/ContentOps-Originals.ps1`); `--off` — none:
 *
 *   docker compose exec -T worker node dist/ops.js originals host-agent "ПК" | --off
 *
 * The check in the VM (SPEC §9.4): the switch of the check and the nightly audit, a run now
 * (`copy` writes the copies not made yet, `check` streams the copies back, `audit` lists the
 * clouds, `free` releases the uploads and removes from our disk the blobs of reliable
 * originals), the paths of a model for rclone (`originals.model_config`, see ops/README.md):
 *
 *   docker compose exec -T worker node dist/ops.js originals on|off
 *   docker compose exec -T worker node dist/ops.js originals check|audit|copy|free
 *   docker compose exec -T worker node dist/ops.js policy originals.model_config '{…}' --model lora
 *
 * The duplicates of a model's Я.Диск in MEGA under the names Windows gave them (`dedupe.ts`):
 * without `--yes` only the counts; with it each goes for good once the bytes of both nodes are
 * the revision's; `--list` — the paths too:
 *
 *   docker compose exec -T worker node dist/ops.js originals mega-dedupe lora [--yes] [--list]
 *
 * A value of «Пороги» by its key, and the settings without a screen (`hub_ad_markers` of a page,
 * `import_batch_scope` of a model); `off` — not set:
 *
 *   docker compose exec -T worker node dist/ops.js policy hub_candidate_tolerance 30
 *   docker compose exec -T worker node dist/ops.js policy hub_ad_markers '{"tags":["#ads"]}' --page lora-1
 */

const USAGE = `usage:
  ops.js verify-blobs [--wait]
  ops.js purge-blobs --report <work id> [--yes]
  ops.js purge-blobs --only <sha256> [--only <sha256>…] [--yes]   (just these files, with their previews)
  ops.js stage <file> --model <code>       (test runs before stage 3)
  ops.js render <sha256> --model <code> [--keep-metadata]
  ops.js freeze <model> <source label> [YYYY-MM-DD] [--wait]
  ops.js freeze-export <model> [YYYY-MM-DD]
  ops.js import-report <model> [plan|reconcile|<work id>]   (Markdown, out of git)
  ops.js claims <model> [--yes]            (the claims an alias missed become placements)
  ops.js release-report <model> [--list <copy list>]   («Можно освобождать», Markdown, out of git)
  ops.js hub-history <model> [page]        (the Hub history pass again after a library batch)
  ops.js video-copies <model> [--min 85] [--yes]   (pairs «похоже на ролик»; --yes queues missing prints)
  ops.js custom-copies --model <m>          (signals «Копии кастомов» for copies already in the catalog)
  ops.js smoke-setup [--token]             (the smoke model and agent; a new token once)
  ops.js agent <name> --role manager|reader --models <a,b> [--token]   (a new token once)
  ops.js hub-agent <name> --code <hub code> | --off   (whose Agency Hub key acts as this agent)
  ops.js person <login> --name <имя> --role manager|reader --models <a,b>   (a temporary password once)
  ops.js grant <login> --models <a,b>      (the models a person already there lacks)
  ops.js close-hub-person <login>          (a person of Hub's registry whom Hub no longer has)
  ops.js contractor <name> --model <m> [--channel <code>] [--contact <text>] [--format upload|master|compat]
  ops.js switch <integration> <switch>=on|off ...   (ydisk.lora scan=on, agents enabled=on)
  ops.js policy <key> <json|off> [--model <m>] [--page <p>] [--type PPV]   (thresholds, hub_ad_markers…)
  ops.js originals seed <model> [--mega <lsjson>] [--mega-root <path>] [--checks <dir>] [--manifest <tsv>] [--manifest-root <path>] [--yes]
  ops.js originals status [<model>]       (originals, reliable, decided, releasable)
  ops.js originals host-agent <name> | --off   (the agent whose token the PC's tasks use)
  ops.js originals on|off                 (the copy, the check, the nightly audit, the freeing of the VM)
  ops.js originals check|audit|copy|free  (a run now)
  ops.js originals mega-dedupe <model> [--yes] [--list]   (MEGA duplicates under Windows names)
${ANNOTATION_USAGE}`

function out(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

async function writeFull(text: string): Promise<void> {
  if (!process.stdout.write(text)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve))
  }
}

async function waitFor<R = VerifyReport>(
  db: Db,
  id: string,
  label = 'verify-blobs',
): Promise<{ state: string; report: R | null; paused_reason: string | null }> {
  for (;;) {
    const { rows } = await db.execute<{
      state: string
      report: R | null
      paused_reason: string | null
      num: string | null
      den: string | null
      note: string | null
    }>(sql`
      SELECT state, report, paused_reason, progress_num AS num, progress_den AS den,
             progress_note AS note
        FROM work_operations WHERE id = ${id}::uuid`)
    const row = rows[0]
    if (!row) throw new Error(`no work ${id}`)
    // A switched-off area holds the work until it is switched on: nothing to wait for here.
    if (['succeeded', 'failed', 'cancelled'].includes(row.state) || row.paused_reason) return row
    if (row.num !== null) {
      process.stderr.write(`${label}: ${row.num} / ${row.den ?? '?'} ${row.note ?? ''}\n`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
}

/**
 * `ops.js originals mega-dedupe`: its own flags (`--list` is a flag here) and its own rclone,
 * one run at a time; Ctrl-C stops it, a delete once sent ends and the run goes to the journal.
 */
async function megaDedupeCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { yes: { type: 'boolean' }, list: { type: 'boolean' } },
    allowPositionals: true,
  })
  const [model] = positionals
  if (!model || positionals.length > 1) throw new Error(USAGE)
  const config = loadConfig({ ...process.env, ROLE: 'worker' })
  if (!config.RCLONE_CONFIG) throw new Error('RCLONE_CONFIG is not set: no rclone to reach MEGA')
  const pool = createPool(config.DATABASE_URL as string, { max: 3, applicationName: 'ops' })
  const db = createDb(pool)
  const transport = new RcloneTransport({
    binary: config.RCLONE_BIN,
    config: config.RCLONE_CONFIG,
    log: (line) => process.stderr.write(`${line}\n`),
    ...(config.ORIGINALS_BWLIMIT ? { bwlimit: config.ORIGINALS_BWLIMIT } : {}),
  })
  const controller = new AbortController()
  const stop = () => {
    process.stderr.write('mega-dedupe: stopping; a delete already sent ends first\n')
    controller.abort(new Error('stopped by the owner'))
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const name of signals) process.once(name, stop)
  // A closed pipe (the ssh session gone) must not end the run before its journal entry.
  const ignore = () => {}
  process.stdout.on('error', ignore)
  process.stderr.on('error', ignore)
  const lock = await pool.connect()
  let locked = false
  try {
    const { rows } = await lock.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(hashtextextended('ops:mega-dedupe', 0)) AS locked`,
    )
    locked = rows[0]?.locked === true
    if (!locked) throw new Error('another mega-dedupe run is already in progress')
    const report = await megaDedupe(db, {
      model,
      transport,
      write: values.yes === true,
      list: values.list === true,
      streams: config.ORIGINALS_STREAMS,
      signal: controller.signal,
      progress: (line) => process.stderr.write(`${line}\n`),
    })
    if (!report.written) {
      process.stderr.write(
        'originals mega-dedupe: nothing downloaded or deleted; run again with --yes\n',
      )
    }
    out(report)
    return report.stopped === 'interrupted' ? 130 : 0
  } finally {
    for (const name of signals) process.off(name, stop)
    if (locked) {
      await lock
        .query(`SELECT pg_advisory_unlock(hashtextextended('ops:mega-dedupe', 0))`)
        .catch(() => undefined)
    }
    lock.release()
    await transport.close()
    await pool.end()
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv
  if (command === 'originals' && rest[0] === 'mega-dedupe') return megaDedupeCommand(rest.slice(1))
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      wait: { type: 'boolean' },
      report: { type: 'string' },
      only: { type: 'string', multiple: true },
      yes: { type: 'boolean' },
      model: { type: 'string' },
      'keep-metadata': { type: 'boolean' },
      token: { type: 'boolean' },
      role: { type: 'string' },
      models: { type: 'string' },
      name: { type: 'string' },
      page: { type: 'string' },
      type: { type: 'string' },
      list: { type: 'string' },
      channel: { type: 'string' },
      contact: { type: 'string' },
      format: { type: 'string' },
      min: { type: 'string' },
      // ops.js annotation …
      types: { type: 'string' },
      stages: { type: 'string' },
      privacy: { type: 'string' },
      price: { type: 'string', multiple: true },
      'no-frames': { type: 'boolean' },
      by: { type: 'string' },
      fields: { type: 'string' },
      frames: { type: 'string' },
      'max-usd': { type: 'string' },
      with: { type: 'string' },
      pass: { type: 'string' },
      limit: { type: 'string' },
      probe: { type: 'boolean' },
      since: { type: 'string' },
      // ops.js hub-agent …
      code: { type: 'string' },
      off: { type: 'boolean' },
      // ops.js originals …
      mega: { type: 'string' },
      'mega-root': { type: 'string' },
      checks: { type: 'string' },
      manifest: { type: 'string' },
      'manifest-root': { type: 'string' },
    },
    allowPositionals: true,
  })
  const config = loadConfig({ ...process.env, ROLE: 'worker' })
  const pool = createPool(config.DATABASE_URL as string, { max: 2, applicationName: 'ops' })
  const db = createDb(pool)
  try {
    if (command === 'verify-blobs') {
      const { work, created } = await enqueueVerifyBlobs(db)
      process.stderr.write(`verify-blobs: work ${work.id}${created ? '' : ' (already running)'}\n`)
      if (!values.wait) {
        out({ operation_id: work.id })
        return 0
      }
      const done = await waitFor(db, work.id)
      out({ operation_id: work.id, state: done.state, report: done.report })
      return done.state === 'succeeded' ? 0 : 1
    }
    if (command === 'purge-blobs') {
      const only = values.only ?? []
      if (only.length > 0 === Boolean(values.report)) throw new Error(USAGE)
      if (only.some((sha) => !/^[0-9a-f]{64}$/.test(sha))) {
        throw new Error('--only takes a whole sha256, 64 hex digits')
      }
      if (only.length > 0 && !values.yes) {
        const { rows: named } = await db.execute(sql`
          SELECT encode(sha256, 'hex') AS sha256, state, byte_size::float8 AS bytes,
                 blob_is_referenced(sha256) AS referenced
            FROM blobs WHERE encode(sha256, 'hex') = ANY (${sql.param(only)}::text[])`)
        out({ would_remove: named })
        return 0
      }
      const { rows } = await db.execute<{ state: string; report: VerifyReport | null }>(sql`
        SELECT state, report FROM work_operations
         WHERE id = ${values.report ?? null}::uuid AND kind = 'verify_blobs'`)
      const run = rows[0]
      if (only.length === 0 && (run?.state !== 'succeeded' || !run.report)) {
        throw new Error('the report is not a finished verify-blobs run')
      }
      const listed =
        only.length > 0 ? only.map((sha256) => ({ sha256 })) : (run?.report?.unreferenced ?? [])
      const uploads = run?.report?.abandoned_uploads ?? []
      if (!values.yes && run?.report) {
        out({
          would_remove: listed.length,
          bytes: run.report.unreferenced_bytes,
          ...(run.report.unreferenced_by_origin
            ? { by_origin: run.report.unreferenced_by_origin }
            : {}),
          ...(run.report.held_web_uploads ? { held_web_uploads: run.report.held_web_uploads } : {}),
          blobs: listed,
          abandoned_uploads: uploads,
        })
        return 0
      }
      const store = new BlobStore({
        dataRoot: config.DATA_ROOT as string,
        derivedRoot: config.DERIVED_ROOT as string,
        tmpRoot: config.TMP_ROOT as string,
      })
      // Serialise owner purges so settling interrupted `owner:` storage_operations is race-free.
      const lockClient = await pool.connect()
      let locked = false
      try {
        const { rows: got } = await lockClient.query<{ locked: boolean }>(
          `SELECT pg_try_advisory_lock(hashtextextended('ops:purge-blobs', 0)) AS locked`,
        )
        locked = got[0]?.locked === true
        if (!locked) throw new Error('another purge-blobs run is already in progress')
        const reconciled = await reconcileStorage(db, store, 'owner:')
        if (reconciled.cancelled + reconciled.committed + reconciled.failed > 0) {
          process.stderr.write(
            `purge-blobs: reconciled interrupted owner ops (${JSON.stringify(reconciled)})\n`,
          )
        }
        const outcomes: Record<string, string> = {}
        for (const blob of listed) {
          outcomes[blob.sha256] = await purgeBlob(
            db,
            store,
            blob.sha256,
            `owner:${hostname()}:${process.pid}`,
          )
        }
        // Abandoned web uploads (SPEC §9.1): checked again under the row — never one that
        // became a blob or received chunks in the last day — then the tus folder goes.
        const staleCutoffMs = Date.now() - 24 * 60 * 60 * 1000
        const removedUploads: string[] = []
        for (const upload of uploads) {
          const gone = await withActorTx(
            db,
            {
              actor: SYSTEM_ACTOR('owner purge'),
              action: 'upload.purge',
              requestId: `purge:${values.report}:${upload.upload_id}`,
            },
            async (tx) => {
              const { rows: live } = await tx.execute<{ id: string; state: string }>(sql`
                SELECT id, state FROM web_uploads
                 WHERE model_id = ${upload.model_id}::uuid AND upload_id = ${upload.upload_id}
                   AND sha256 IS NULL AND state <> 'registered'
                 FOR UPDATE`)
              if (!live[0]) return false
              const filePath = join(config.DATA_ROOT as string, upload.key)
              if (live[0].state === 'receiving' || live[0].state === 'received') {
                const info = await stat(filePath).catch(() => null)
                if (info && info.mtimeMs >= staleCutoffMs) return false
              }
              await rm(dirname(filePath), {
                recursive: true,
                force: true,
              })
              await tx.execute(sql`
                UPDATE web_uploads SET state = 'abandoned', error = coalesce(error, 'удалено командой владельца')
                 WHERE id = ${live[0].id}::uuid`)
              return true
            },
          )
          if (gone) removedUploads.push(upload.upload_id)
        }
        out({ outcomes, abandoned_uploads_removed: removedUploads })
        return 0
      } finally {
        if (locked) {
          await lockClient
            .query(`SELECT pg_advisory_unlock(hashtextextended('ops:purge-blobs', 0))`)
            .catch(() => undefined)
        }
        lockClient.release()
      }
    }
    if (command === 'freeze') {
      const [model, label, date] = positionals
      if (!model || !label) throw new Error(USAGE)
      const queued = await enqueueFreeze(db, {
        model,
        source: label,
        ...(date ? { date } : {}),
      })
      const { work } = queued
      process.stderr.write(
        `freeze: ${work.workKey} of «${queued.source.label}», work ${work.id}` +
          `${queued.created ? '' : ` (already ${work.state})`}\n`,
      )
      if (!values.wait) {
        out({ operation_id: work.id, work_key: work.workKey, state: work.state })
        return 0
      }
      const done = await waitFor(db, work.id, 'freeze')
      out({ operation_id: work.id, ...done })
      return done.state === 'succeeded' ? 0 : 1
    }
    if (command === 'smoke-setup') {
      const result = await smokeSetup(db, {
        token: values.token === true,
        log: (line) => process.stderr.write(`${line}\n`),
      })
      if (!result.agents_enabled) {
        process.stderr.write(
          'smoke-setup: «Агенты» are off (Настройки › Интеграции): the token is refused until the owner turns them on\n',
        )
      }
      out(result)
      return 0
    }
    if (command === 'agent') {
      const [name] = positionals
      if (!name || !values.role || !values.models) throw new Error(USAGE)
      const result = await opsAgent(db, {
        name,
        role: values.role,
        models: values.models
          .split(',')
          .map((code) => code.trim())
          .filter(Boolean),
        token: values.token === true,
      })
      if (!result.agents_enabled) {
        process.stderr.write(
          'agent: «Агенты» are off: the token is refused until `ops.js switch agents enabled=on`\n',
        )
      }
      out(result)
      return 0
    }
    if (command === 'hub-agent') {
      const [name] = positionals
      if (!name || (values.code === undefined) === (values.off !== true)) throw new Error(USAGE)
      const result = await opsHubAgent(db, {
        name,
        code: values.off ? null : (values.code ?? null),
      })
      if (!result.agents_enabled) {
        process.stderr.write(
          'hub-agent: «Агенты» are off: the hub key is refused until `ops.js switch agents enabled=on`\n',
        )
      }
      out(result)
      return 0
    }
    if (command === 'person') {
      const [login] = positionals
      if (!login || !values.name || !values.role || !values.models) throw new Error(USAGE)
      out(
        await opsPerson(db, {
          login,
          name: values.name,
          role: values.role,
          models: values.models
            .split(',')
            .map((code) => code.trim())
            .filter(Boolean),
        }),
      )
      return 0
    }
    if (command === 'grant') {
      const [login] = positionals
      if (!login || !values.models) throw new Error(USAGE)
      out(
        await opsGrant(db, {
          login,
          models: values.models
            .split(',')
            .map((code) => code.trim())
            .filter(Boolean),
        }),
      )
      return 0
    }
    if (command === 'close-hub-person') {
      const [login] = positionals
      if (!login || positionals.length > 1) throw new Error(USAGE)
      out(await opsCloseHubPerson(db, { login }))
      return 0
    }
    if (command === 'contractor') {
      const [name] = positionals
      if (!name || !values.model) throw new Error(USAGE)
      out(
        await opsContractor(db, {
          name,
          model: values.model,
          channel: values.channel,
          contact: values.contact,
          format: values.format,
        }),
      )
      return 0
    }
    if (command === 'switch') {
      const [integration, ...pairs] = positionals
      if (!integration || pairs.length === 0) throw new Error(USAGE)
      out({ integration, switches: await opsSwitch(db, integration, pairs) })
      return 0
    }
    if (command === 'policy') {
      const [key, value] = positionals
      if (!key || value === undefined) throw new Error(USAGE)
      out(
        await opsPolicy(db, {
          key,
          value,
          model: values.model,
          page: values.page,
          type: values.type,
        }),
      )
      return 0
    }
    if (command === 'annotation') {
      const result = await annotationCli(db, positionals, values, process.env)
      if (result.text !== undefined) process.stdout.write(result.text)
      if (result.json !== undefined) out(result.json)
      return 0
    }
    if (command === 'originals') {
      const [action, model] = positionals
      if (action === 'status') {
        out(await originalsStatus(db, model))
        return 0
      }
      if (action === 'host-agent') {
        // `model` is the agent's name here.
        if (!model === (values.off !== true)) throw new Error(USAGE)
        const result = await opsHostAgent(db, values.off ? null : (model ?? null))
        if (!result.agents_enabled) {
          process.stderr.write(
            'originals host-agent: «Агенты» are off: the token is refused until `ops.js switch agents enabled=on`\n',
          )
        }
        out(result)
        return 0
      }
      if (action === 'on' || action === 'off') {
        const result = await setOriginalsSwitch(db, action === 'on')
        if (result.enabled && result.configured.length === 0) {
          process.stderr.write(
            'originals: no model has originals.model_config: nothing is checked until one has\n',
          )
        }
        out(result)
        return 0
      }
      if (action === 'check' || action === 'audit' || action === 'copy' || action === 'free') {
        const { work, created } = await enqueueOriginals(db, `originals_${action}`)
        process.stderr.write(
          `originals ${action}: work ${work.id}${created ? '' : ' (one is already waiting)'}\n`,
        )
        out({ work: work.id, state: work.state, created })
        return 0
      }
      if (action !== 'seed' || !model) throw new Error(USAGE)
      const report = await seedOriginals(db, {
        model,
        ...(values.mega ? { mega: values.mega } : {}),
        ...(values['mega-root'] ? { megaRoot: values['mega-root'] } : {}),
        ...(values.checks ? { checks: values.checks } : {}),
        ...(values.manifest ? { manifest: values.manifest } : {}),
        ...(values['manifest-root'] ? { manifestRoot: values['manifest-root'] } : {}),
        write: values.yes === true,
      })
      if (!report.written) {
        process.stderr.write('originals seed: nothing written; run again with --yes to write\n')
      }
      out(report)
      return 0
    }
    if (command === 'hub-history') {
      const [model, account] = positionals
      if (!model) throw new Error(USAGE)
      const queued = await enqueueHistoryPass(db, { model, account: account ?? null })
      out(queued)
      return 0
    }
    if (command === 'custom-copies') {
      out(await opsCustomCopies(db, { model: values.model ?? positionals[0] }))
      return 0
    }
    if (command === 'video-copies') {
      const [code] = positionals
      if (!code) throw new Error(USAGE)
      const { rows } = await db.execute<{ id: string; code: string }>(sql`
        SELECT id, code FROM models WHERE code = ${code}`)
      const model = rows[0]
      if (!model) throw new Error(`${code}: no such model`)
      const min = values.min === undefined ? null : Number(values.min)
      if (min !== null && !Number.isFinite(min)) throw new Error('--min is a percent, 0–100')
      // The setting of the model, as intake reads it, when no --min is given.
      const { rows: set } = await db.execute<{ value: unknown }>(sql`
        SELECT value FROM policy_settings
         WHERE key = 'video_suggest_threshold' AND account_id IS NULL AND item_type IS NULL
           AND (model_id IS NULL OR model_id = ${model.id}::uuid) AND value IS NOT NULL
         ORDER BY model_id NULLS LAST LIMIT 1`)
      const setting = typeof set[0]?.value === 'number' ? (set[0].value as number) : null
      const report = await videoCopiesReport(db, model, min ?? setting)
      if (!values.yes) {
        out(report)
        return 0
      }
      const { phash } = await detectToolVersions()
      const queued = await enqueueVideoPrints(
        db,
        phash,
        model.id,
        new Date().toISOString().slice(0, 10),
      )
      out({ ...report, queued_prints: queued })
      return 0
    }
    if (command === 'freeze-export') {
      const [model, date] = positionals
      if (!model) throw new Error(USAGE)
      for await (const line of freezeRegister(db, { model, ...(date ? { date } : {}) })) {
        if (!process.stdout.write(`${JSON.stringify(line)}\n`)) {
          await new Promise((resolve) => process.stdout.once('drain', resolve))
        }
      }
      return 0
    }
    if (command === 'import-report') {
      const [model, work] = positionals
      if (!model) throw new Error(USAGE)
      await writeFull(await importReportMarkdown(db, model, work ?? null))
      return 0
    }
    if (command === 'claims') {
      const [model] = positionals
      if (!model) throw new Error(USAGE)
      out(await claimsCommand(db, model, values.yes === true))
      return 0
    }
    if (command === 'release-report') {
      const [model] = positionals
      if (!model) throw new Error(USAGE)
      const list = values.list ?? config.LEGACY_COPY_LIST ?? null
      await writeFull(releaseMarkdown(await releaseReport(db, model, list)))
      return 0
    }
    if (command === 'stage' || command === 'render') {
      const store = new BlobStore({
        dataRoot: config.DATA_ROOT as string,
        derivedRoot: config.DERIVED_ROOT as string,
        tmpRoot: config.TMP_ROOT as string,
      })
      const model = values.model
      const target = positionals[0]
      if (!model || !target) throw new Error(USAGE)
      const out =
        command === 'stage'
          ? await stageForTest(db, store, model, target)
          : await renderForTest(db, model, target, values['keep-metadata'] !== true)
      out && process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
      return 0
    }
    process.stderr.write(`${USAGE}\n`)
    return 2
  } finally {
    await pool.end()
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  },
)
