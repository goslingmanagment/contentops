import { hostname } from 'node:os'
import {
  createDb,
  createPool,
  type Db,
  resumeSwitch,
  runMigrations,
  type values,
  type WorkHandler,
  WorkRunner,
  WorkScheduler,
} from '@contentops/db'
import { createHubAgentKeys, createHubSignin, createPersonDoor } from '@contentops/hub'
import type { ToolVersions } from '@contentops/media'
import { sql } from 'drizzle-orm'
import type { Logger } from 'pino'
import { configuredProviders, envProviders } from './annotation/providers'
import { annotateHandler } from './annotation/work'
import { createHubAgentKeyService, type HubAgentKeyService } from './auth/hub-agent-keys'
import { parseModelMap } from './auth/hub-people'
import type { HubSigninSetup } from './auth/hub-signin'
import { type Config, ConfigError, loadConfig } from './config'
import { isMountpoint, missingVolumes } from './health'
import { hubHistoryHandler } from './hub/match/auto'
import { hubPublishHandler, publicationStreams } from './hub/publish'
import { storedMedia } from './hub/publish-media'
import { envHubClient, hubStreams, hubSyncHandler } from './hub/sync'
import { envHubOrdersClient, hubOrderStreams, hubOrdersHandler } from './hub-orders/work'
import { draftZipExport } from './intake/draft-files'
import { fetchHandler } from './intake/fetch'
import { intakeMediaHandlers } from './intake/media'
import { scanHandler, scanStreams } from './intake/scan'
import { envSourceFactory } from './intake/source-client'
import { startStagingSweep } from './intake/staging'
import { unpackArchiveHandler } from './legacy/archive'
import { importParseHandler } from './legacy/parse'
import { createLogger } from './logger'
import { startGenerationCollector } from './media/collector'
import { createMediaEnv } from './media/pipeline'
import { startRenditionRebuild } from './media/rebuild'
import { imageThrottle, mediaHandlers, startExportSweep } from './media/roles'
import { BlobStore } from './media/storage'
import { reconcileStorage, sweepIncoming } from './media/storage-ops'
import { enqueueVideoPrints } from './media/work/print'
import { originalsWorker } from './originals/work'
import { enqueueOpenRowCopies } from './plan/composition'
import { buildServer } from './server'
import { createWorkGate } from './work-gate'

type WorkRole = (typeof values.workRoles)[number]

function readConfig(): Config {
  try {
    return loadConfig()
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error
    process.stderr.write(`${error.message}\n`)
    process.exit(1)
  }
}

/** Runs `stop` once on SIGTERM / SIGINT (`docker compose stop`), then exits. */
function onStop(logger: Logger, stop: () => Promise<void>): void {
  let stopping = false
  const handle = async (signal: NodeJS.Signals) => {
    if (stopping) return
    stopping = true
    logger.info({ signal }, 'stopping')
    try {
      await stop()
      process.exit(0)
    } catch (error) {
      logger.error({ err: error }, 'stop failed')
      process.exit(1)
    }
  }
  process.once('SIGTERM', handle)
  process.once('SIGINT', handle)
}

function required(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`${name} is not set`)
  return value
}

/**
 * «Войти через хаб» (SPEC §11.1): its own name, Hub's console and a key with `signin:<client>`
 * (`HUB_SIGNIN_KEY`, or `HUB_API_KEY` carries the capability). Without one of them — the
 * password only, as before.
 */
function hubSigninOf(config: Config, logger: Logger): HubSigninSetup | undefined {
  const key = config.HUB_SIGNIN_KEY ?? config.HUB_API_KEY
  if (!config.HUB_SIGNIN_ORIGIN || !config.HUB_BASE_URL || !key) return undefined
  logger.info(
    {
      origin: config.HUB_SIGNIN_ORIGIN,
      client: config.HUB_SIGNIN_CLIENT,
      owner_linked_by_config: config.HUB_SIGNIN_OWNER !== undefined,
    },
    'hub sign-in offered',
  )
  return {
    hub: createHubSignin({ baseUrl: config.HUB_BASE_URL, key, client: config.HUB_SIGNIN_CLIENT }),
    origin: config.HUB_SIGNIN_ORIGIN,
    ownerLogin: config.HUB_SIGNIN_OWNER ?? null,
    modelMap: parseModelMap(config.HUB_MODEL_MAP),
  }
}

/**
 * Hub's person's door (package C3): the same Hub address and sign-in key as «Войти через хаб»
 * (`signin:<client>`); without them — none, and «Съёмка» shows the last background read.
 */
function personDoorOf(config: Config) {
  const key = config.HUB_SIGNIN_KEY ?? config.HUB_API_KEY
  if (!config.HUB_BASE_URL || !key) return null
  return createPersonDoor({ baseUrl: config.HUB_BASE_URL, key, client: config.HUB_SIGNIN_CLIENT })
}

/**
 * An agent's Agency Hub key (SPEC §11.1, ecosystem M2): Hub's address and ContentOps' own key with
 * `introspect:agent_keys`. Without one of them hub keys are not accepted, as before.
 */
function hubAgentKeysOf(config: Config, logger: Logger): HubAgentKeyService | undefined {
  if (!config.HUB_BASE_URL || !config.HUB_INTROSPECT_KEY) return undefined
  logger.info('agents may call with their hub key')
  return createHubAgentKeyService(
    createHubAgentKeys({ baseUrl: config.HUB_BASE_URL, key: config.HUB_INTROSPECT_KEY }),
    {
      onError: (error) => logger.warn({ err: error }, 'the hub did not say whose an agent key is'),
    },
  )
}

async function runWeb(config: Config, logger: Logger): Promise<void> {
  const pool = createPool(required(config.DATABASE_URL, 'DATABASE_URL'), {
    applicationName: 'web',
    onIdleError: (error) => logger.warn({ err: error }, 'idle database connection lost'),
  })
  // `/healthz`: web answers, the database takes a query as the app role (SPEC §12.2), the
  // storage roots carry their volume marks.
  const db = createDb(pool)
  const storage = {
    dataRoot: required(config.DATA_ROOT, 'DATA_ROOT'),
    derivedRoot: required(config.DERIVED_ROOT, 'DERIVED_ROOT'),
    tmpRoot: required(config.TMP_ROOT, 'TMP_ROOT'),
  }
  const hubSignin = hubSigninOf(config, logger)
  const hubAgentKeys = hubAgentKeysOf(config, logger)
  const app = buildServer({
    db,
    publicUrl: required(config.PUBLIC_URL, 'PUBLIC_URL'),
    // The app starts without the secrets of switched-off integrations (SPEC §8).
    secrets: {
      hub: config.HUB_API_KEY !== undefined && config.HUB_BASE_URL !== undefined,
      hubBaseUrl: config.HUB_BASE_URL ?? null,
    },
    space: {
      file: config.HOST_SPACE_FILE,
      warnGb: config.SPACE_WARN_GB,
      stopGb: config.SPACE_STOP_GB,
    },
    originalsHostDir: config.ORIGINALS_HOST_DIR ?? null,
    logger,
    trustedProxy: config.TRUSTED_PROXY,
    requireMounts: config.REQUIRE_MOUNTS,
    requireVolumes: config.REQUIRE_VOLUMES,
    storage,
    filesDirect: config.FILES_DIRECT,
    ...(hubSignin ? { hubSignin } : {}),
    ...(hubAgentKeys ? { hubAgentKeys } : {}),
    // «Съёмка» reads and moves orders AS THE SIGNED-IN PERSON: Hub's person's door, with the sign-in key.
    personDoor: personDoorOf(config),
    // A `K-<n>` recorded after the last read of Hub's orders is asked of Hub by its code.
    hubOrdersClient: envHubOrdersClient(config),
  })
  app.addHook('onClose', () => pool.end())
  onStop(logger, () => app.close())
  await app.listen({ host: config.HOST, port: config.PORT })
  // Web uploads register their bytes as blobs (`intake/upload.ts`): what a crash left half
  // done is settled against the disk, as the worker roles do it — only with the disks mounted.
  if ((await missingStorage(config)).length === 0) {
    reconcileStorage(db, new BlobStore(storage), 'web:').then(
      (reconciled) => logger.info({ ...reconciled }, 'storage operations reconciled'),
      (error: unknown) => logger.error({ err: error }, 'storage operations not reconciled'),
    )
  }
}

/** The database is not there yet: its name, its port or its startup (SQLSTATE 57P03). */
const NOT_UP_YET = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', '57P03'])
const MIGRATE_WAIT_MS = 90_000

function notUpYet(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && NOT_UP_YET.has(code)) return true
  }
  return false
}

/**
 * One-shot role of the stack: applies migrations under the advisory lock and exits 0.
 * `docker compose restart` starts it together with `db`, so it waits up to 90 s for the
 * database to come up; a failed migration is never retried.
 */
async function runMigrate(config: Config, logger: Logger): Promise<void> {
  const migrate = () =>
    runMigrations({
      databaseUrl: required(config.MIGRATE_DATABASE_URL, 'MIGRATE_DATABASE_URL'),
      appliedBy: `migrate@${hostname()}`,
      ...(config.MIGRATIONS_DIR ? { migrationsDir: config.MIGRATIONS_DIR } : {}),
      log: (line) => logger.info(line),
    })
  const deadline = Date.now() + MIGRATE_WAIT_MS
  let result: Awaited<ReturnType<typeof migrate>>
  for (;;) {
    try {
      result = await migrate()
      break
    } catch (error) {
      if (!notUpYet(error) || Date.now() > deadline) throw error
      logger.info({ err: error }, 'database is not up yet, waiting')
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
  }
  logger.info(
    { version: result.version, applied: result.applied.map((file) => file.version) },
    result.applied.length > 0 ? 'migrations applied' : 'schema is up to date',
  )
}

const VOLUME_WAIT_MS = 30_000

/** Storage paths of the role that are not mounted (`REQUIRE_VOLUMES`, `REQUIRE_MOUNTS`). */
async function missingStorage(config: Config): Promise<string[]> {
  const mounts = await Promise.all(config.REQUIRE_MOUNTS.map(isMountpoint))
  return [
    ...(await missingVolumes(config.REQUIRE_VOLUMES)),
    ...config.REQUIRE_MOUNTS.filter((_, index) => !mounts[index]),
  ]
}

/**
 * SPEC §12.2: while the disks are not mounted (disk E: in the VM) the workers do not start,
 * otherwise prefetch, previews and frames would land on the system disk. The worker waits
 * here, says so once, and starts when the volume marks appear (`ops/up.sh`).
 */
async function waitForStorage(config: Config, logger: Logger): Promise<void> {
  let warned = false
  for (;;) {
    const missing = await missingStorage(config)
    if (missing.length === 0) return
    if (!warned) {
      logger.warn({ missing }, 'storage is not mounted: the worker waits and claims nothing')
      warned = true
    }
    await new Promise((resolve) => setTimeout(resolve, VOLUME_WAIT_MS))
  }
}

const DATABASE_WAIT_MS = 5_000

/**
 * The database answers before the role touches it: a worker started while PostgreSQL restarts
 * (the night's compaction of the VM's disk, a deploy) waits here, says so once and goes on,
 * instead of failing its start on the first query and starting again in a loop.
 */
async function waitForDatabase(db: Db, logger: Logger): Promise<void> {
  let warned = false
  for (;;) {
    try {
      await db.execute(sql`SELECT 1`)
      if (warned) logger.info('the database answers: the worker starts')
      return
    } catch (error) {
      if (!warned) {
        logger.warn({ err: error }, 'the database does not answer: the worker waits')
        warned = true
      }
      await new Promise((resolve) => setTimeout(resolve, DATABASE_WAIT_MS))
    }
  }
}

/**
 * The hourly Hub poll of the pages (SPEC §8.1) with matching after it, the history pass (SPEC
 * §7) and the publication of plan rows through Hub (SPEC §7, 5б), role `worker`; nothing
 * reaches Hub without the key.
 */
function hubHandlers(
  config: Config,
  store: BlobStore,
  versions: ToolVersions,
): Partial<Record<values.WorkKind, WorkHandler>> {
  const client = envHubClient(config)
  return {
    hub_sync: hubSyncHandler({ client }),
    hub_publish: hubPublishHandler({ client, media: storedMedia(store, versions) }),
    hub_history: hubHistoryHandler(),
    // The hub's custom orders, the outbox of deliveries and the matters (package N, 12.11.2026).
    hub_orders: hubOrdersHandler({ client: envHubOrdersClient(config) }),
  }
}

/** Discovery and fetch from the cloud folders of the models (SPEC §6.1), role `worker`. */
function intakeHandlers(
  config: Config,
  store: BlobStore,
  mediaExport: WorkHandler | undefined,
): Partial<Record<values.WorkKind, WorkHandler>> {
  const factory = envSourceFactory(process.env)
  const legacyCopy =
    config.LEGACY_SOURCE_ROOT && config.LEGACY_COPY_LIST
      ? { root: config.LEGACY_SOURCE_ROOT, listFile: config.LEGACY_COPY_LIST }
      : null
  return {
    scan: scanHandler(factory),
    // «Скачать исходник» of several files is one ZIP; other exports stay the pipeline's.
    export: draftZipExport(store, mediaExport),
    fetch: fetchHandler({
      factory,
      store,
      fetchAheadGb: config.FETCH_AHEAD_GB,
      space: {
        file: config.HOST_SPACE_FILE,
        warnGb: config.SPACE_WARN_GB,
        stopGb: config.SPACE_STOP_GB,
      },
      ...(legacyCopy ? { legacyCopy } : {}),
    }),
    // Archives of the old corpus, unpacked once per their bytes (SPEC §6.3).
    unpack_archive: unpackArchiveHandler({ factory, store, ...(legacyCopy ? { legacyCopy } : {}) }),
  }
}

async function runWorker(role: WorkRole, config: Config, logger: Logger): Promise<void> {
  let stopWork: () => Promise<void> = async () => {}
  // A stop while waiting for the disks just exits: nothing is claimed yet.
  onStop(logger, () => stopWork())
  await waitForStorage(config, logger)

  const pool = createPool(required(config.DATABASE_URL, 'DATABASE_URL'), {
    max: 5,
    applicationName: role,
    onIdleError: (error) => logger.warn({ err: error }, 'idle database connection lost'),
  })
  const db = createDb(pool)
  const log = (line: string, error?: unknown) =>
    error === undefined ? logger.info(line) : logger.error({ err: error }, line)
  const store = new BlobStore({
    dataRoot: required(config.DATA_ROOT, 'DATA_ROOT'),
    derivedRoot: required(config.DERIVED_ROOT, 'DERIVED_ROOT'),
    tmpRoot: required(config.TMP_ROOT, 'TMP_ROOT'),
  })
  const owner = `${role}:${hostname()}:${process.pid}`
  await waitForDatabase(db, logger)
  // Interrupted file operations of this role are settled against the disk before any claim
  // (schema §9.3 «Операции с файлами»).
  const reconciled = await reconcileStorage(db, store, `${role}:`)
  logger.info({ ...reconciled }, 'storage operations reconciled')
  if (role === 'worker' || role === 'worker-video') {
    const incoming = await sweepIncoming(db, store)
    if (incoming.length > 0)
      logger.info({ removed: incoming.length }, 'stale incoming temps removed')
  }
  // The tool versions and recipes of this image; a new pipeline version becomes current.
  const env = await createMediaEnv({ db, store, lp: config.SVTAV1_LP, owner, log })
  logger.info({ pipeline_version: env.pipelineVersion, tools: env.versions }, 'media pipeline')
  if (role === 'worker') {
    // A new platform recipe: the open plan rows get their copies built ahead again (SPEC §9.3).
    const rows = await enqueueOpenRowCopies(db)
    logger.info({ rows }, 'plan copies checked')
  }
  // The providers whose key is in the environment; works that waited for a key go on.
  const providers = envProviders(config)
  if (role === 'worker') {
    for (const provider of configuredProviders(providers)) {
      await resumeSwitch(db, `annotation.key.${provider}`)
    }
  }
  if (role === 'worker-video') {
    // Videos accepted before their prints get them, below every other work (SPEC §6.2).
    const prints = await enqueueVideoPrints(db, env.versions.phash)
    logger.info({ prints }, 'video prints queued')
  }
  // One rclone for the copy, the check and the audit of the originals, only with its configuration.
  const originals = role === 'worker' ? originalsWorker(config, log, { store }) : null
  const handlers: Partial<Record<values.WorkKind, WorkHandler>> = {
    ...mediaHandlers(role, env),
    // Discovery from the cloud folders of the models (SPEC §6.1).
    ...intakeMediaHandlers(role, env),
    ...(role === 'worker' ? intakeHandlers(config, store, mediaHandlers(role, env).export) : {}),
    // The legacy pass of stage 3 and its dry run (SPEC §6.3).
    ...(role === 'worker' ? { import_parse: importParseHandler() } : {}),
    ...(role === 'worker' ? hubHandlers(config, store, env.versions) : {}),
    // The cloud markup (SPEC §8.3): only with the owner's routes, consent and budget.
    ...(role === 'worker' ? { annotate: annotateHandler({ store, providers }) } : {}),
    // The copies of the originals in the clouds, written and checked by their bytes (SPEC §9.4).
    ...(originals?.handlers ?? {}),
  }
  const runner = new WorkRunner({
    db,
    role,
    handlers,
    owner,
    limits: {
      fetch: config.FETCH_JOBS,
      encode: config.ENCODE_JOBS,
      copy: config.COPY_JOBS,
      image: config.IMAGE_JOBS,
    },
    ...(role === 'worker-image' ? { dynamicLimits: imageThrottle(config.IMAGE_JOBS) } : {}),
    gate: createWorkGate(),
    log,
  })
  const stopExports = role === 'worker' ? startExportSweep(store, log) : () => {}
  const stopStaging = role === 'worker' ? startStagingSweep(db, store, log) : () => {}
  // Old rendition generations go once their rebuild has served a day (SPEC §9.1).
  const stopCollector = role === 'worker' ? startGenerationCollector(db, store, log) : () => {}
  // Previews and stills of a recipe that no longer applies are rebuilt in the background, a
  // batch at a time below intake (SPEC §9.1).
  const stopRebuild = role === 'worker-video' ? startRenditionRebuild(db, env, log) : () => {}
  const stopSweep = () => {
    stopExports()
    stopStaging()
    stopCollector()
    stopRebuild()
  }
  // Periodic works (Hub polls, source scans) are scheduled only by `worker`. A source's
  // streams exist while its token is in the environment, Hub's while its key is there.
  const startedAt = new Date()
  const hubConfigured = config.HUB_API_KEY !== undefined && config.HUB_BASE_URL !== undefined
  const scheduler =
    role === 'worker'
      ? new WorkScheduler({
          db,
          streams: async () => [
            ...(await scanStreams(db, process.env, startedAt)),
            ...(await hubStreams(db, { configured: hubConfigured, since: startedAt })),
            ...(await publicationStreams(db, { configured: hubConfigured })),
            ...(await hubOrderStreams(db, { configured: hubConfigured })),
            ...((await originals?.streams()) ?? []),
          ],
          pollMs: 10_000,
          log,
        })
      : null
  stopWork = async () => {
    stopSweep()
    await scheduler?.stop()
    // Running works go back to the queue without counting the attempt.
    await runner.stop()
    await originals?.stop()
    await pool.end()
  }
  runner.start()
  scheduler?.start()
  logger.info({ kinds: Object.keys(handlers), owner: runner.owner }, 'worker started')
}

const config = readConfig()
const logger = createLogger({ level: config.LOG_LEVEL, role: config.ROLE })

try {
  switch (config.ROLE) {
    case 'web':
      await runWeb(config, logger)
      break
    case 'migrate':
      await runMigrate(config, logger)
      process.exit(0)
      break
    default:
      await runWorker(config.ROLE, config, logger)
  }
} catch (error) {
  logger.fatal({ err: error }, `${config.ROLE} failed`)
  process.exit(1)
}
