import type { Db } from '@contentops/db'
import type { PersonDoor } from '@contentops/hub'
import { sql } from 'drizzle-orm'
import type { Logger } from 'pino'
import { createAuthorize } from './access'
import { type AppDeps, buildApp } from './app'
import { createAuthenticate } from './auth/authenticate'
import type { HubAgentKeyService } from './auth/hub-agent-keys'
import {
  createHubSigninService,
  endOverGrant,
  type HubSigninSetup,
  registerHubSignin,
} from './auth/hub-signin'
import { createCommands, createFailureRecorder } from './commands'
import { createHandlers } from './handlers/index'
import type { HubOrdersClientFactory } from './hub-orders/work'
import { envSourceFactory } from './intake/source-client'
import { registerSourceThumbs } from './intake/source-thumbs'
import { registerTus } from './intake/tus'
import { BlobStore, type StorageRoots } from './media/storage'
import type { IntegrationSecrets } from './services'
import { PILOT_SPACE, type SpaceOptions } from './space'

export interface ServerOptions {
  db: Db
  /** `PUBLIC_URL`: https gives `Secure` cookies. */
  publicUrl: string
  secrets: IntegrationSecrets
  /** Token variables of the cloud sources; `process.env` by default. */
  sourceEnv?: Record<string, string | undefined>
  /** Free space of the host disks for «Состояние» and the space card. */
  space?: SpaceOptions
  /** `ORIGINALS_HOST_DIR`: the share with the PC's lists — the line «Оригиналы» and the release (SPEC §9.4, §12.2). */
  originalsHostDir?: string | null
  logger?: Logger
  trustedProxy?: readonly string[]
  requireMounts?: readonly string[]
  requireVolumes?: readonly string[]
  /** `DATA_ROOT`, `DERIVED_ROOT`, `TMP_ROOT`. */
  storage: StorageRoots
  /** `FILES_DIRECT=1`: stream files from `web` (development without nginx). */
  filesDirect?: boolean
  /** «Войти через хаб» (`HUB_SIGNIN_*`); absent — the password only. */
  hubSignin?: HubSigninSetup
  /** An agent's hub key (`HUB_INTROSPECT_KEY`); absent — such keys are not accepted. */
  hubAgentKeys?: HubAgentKeyService
  /** Hub's person's door, for «Съёмка» as the signed-in person (package C3). */
  personDoor?: PersonDoor | null
  /** ContentOps' agent key in Hub: a `K-<n>` recorded after the last read is asked by its code. */
  hubOrdersClient?: HubOrdersClientFactory
}

/** The `web` role: the table routes on the database, sessions, rights and the journal. */
export function buildServer(options: ServerOptions) {
  const { db } = options
  const hubSignin = options.hubSignin ? createHubSigninService(db, options.hubSignin) : null
  const services = {
    db,
    command: createCommands(db),
    hubSignin,
    ...(options.personDoor ? { personDoor: options.personDoor } : {}),
    ...(options.hubOrdersClient ? { hubOrdersClient: options.hubOrdersClient } : {}),
    hubModelMap: options.hubSignin?.modelMap ?? {},
    secureCookies: options.publicUrl.startsWith('https:'),
    secrets: options.secrets,
    sourceEnv: options.sourceEnv ?? process.env,
    space: options.space ?? { file: undefined, ...PILOT_SPACE },
    originalsHostDir: options.originalsHostDir ?? null,
    store: new BlobStore(options.storage),
  }
  const authenticate = createAuthenticate(db, hubSignin, options.hubAgentKeys ?? null)
  const authorize = createAuthorize(db)
  const deps: AppDeps = {
    handlers: createHandlers(services),
    authenticate,
    routes: (api) => {
      registerSourceThumbs(api, {
        db,
        authenticate,
        factory: envSourceFactory(services.sourceEnv),
        cacheDir: options.storage.tmpRoot,
      })
      registerTus(api, { db, authenticate, authorize, dataRoot: services.store.roots.dataRoot })
      registerHubSignin(api, { db, service: hubSignin, secureCookies: services.secureCookies })
    },
    authorize,
    recordFailure: createFailureRecorder(db),
    onGrantOver: (ctx) => endOverGrant(db, ctx, services.secureCookies),
    checks: { db: () => db.execute(sql`SELECT 1`) },
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.trustedProxy ? { trustedProxy: options.trustedProxy } : {}),
    ...(options.requireMounts ? { requireMounts: options.requireMounts } : {}),
    ...(options.requireVolumes ? { requireVolumes: options.requireVolumes } : {}),
    filesDirect: options.filesDirect === true,
    allowedOrigins: [
      new URL(options.publicUrl).origin,
      ...(options.hubSignin ? [new URL(options.hubSignin.origin).origin] : []),
    ],
  }
  return buildApp(deps)
}
