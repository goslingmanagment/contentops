import type { Db, Queryable, Tx } from '@contentops/db'
import {
  canonicalJson,
  DEFAULT_PLATFORM_PROFILE,
  type DigestedRecipe,
  detectToolVersions,
  masterRecipe,
  PHOTO_DERIVATIVE_KINDS,
  type PlatformProfile,
  photoRecipes,
  platformRecipe,
  probeRecipe,
  type Recipe,
  sha256Hex,
  type ToolVersions,
  VIDEO_DERIVATIVE_KINDS,
  videoDerivativeRecipes,
} from '@contentops/media'
import { sql } from 'drizzle-orm'
import type { BlobStore } from './storage'

/**
 * What every media handler shares: the database, the store, the pinned tool versions and
 * the recipes they give, the encoder settings of the role.
 */
export interface MediaEnv {
  db: Db
  store: BlobStore
  versions: ToolVersions
  recipes: PipelineRecipes
  /** `SVTAV1_LP` of the master encode. */
  lp: number
  /** Extra niceness of the tool processes (the role itself runs under `nice`). */
  niceness?: number
  platform: PlatformProfile
  /** `pipeline_versions.version` that is current for this image. */
  pipelineVersion: string
  /** Lease owner prefix of the role: storage operations carry it. */
  owner: string
  log: (line: string, error?: unknown) => void
}

export interface PipelineRecipes {
  master: DigestedRecipe
  probeVideo: DigestedRecipe
  probePhoto: DigestedRecipe
  video: ReturnType<typeof videoDerivativeRecipes>
  /** Previews and stills of an HDR source: its own recipes, an SDR one stays (SPEC §9.3). */
  videoHdr: ReturnType<typeof videoDerivativeRecipes>
  photo: ReturnType<typeof photoRecipes>
  /** A copy of an HDR master has a recipe of its own: an SDR copy stays valid (SPEC §9.3). */
  platform: {
    kept: DigestedRecipe
    stripped: DigestedRecipe
    hdrKept: DigestedRecipe
    hdrStripped: DigestedRecipe
  }
}

export function pipelineRecipes(
  versions: ToolVersions,
  lp: number,
  platform: PlatformProfile = DEFAULT_PLATFORM_PROFILE,
): PipelineRecipes {
  const photo = photoRecipes(versions)
  return {
    master: masterRecipe(versions, lp),
    probeVideo: probeRecipe(versions),
    probePhoto: photo.probe,
    video: videoDerivativeRecipes(versions),
    videoHdr: videoDerivativeRecipes(versions, true),
    photo,
    platform: {
      kept: platformRecipe(versions, platform, false),
      stripped: platformRecipe(versions, platform, true),
      hdrKept: platformRecipe(versions, platform, false, true),
      hdrStripped: platformRecipe(versions, platform, true, true),
    },
  }
}

const PLATFORM_DIGESTS = {
  kept: 'platform',
  stripped: 'platform.stripped',
  hdrKept: 'platform.hdr',
  hdrStripped: 'platform.hdr.stripped',
} as const satisfies Record<keyof PipelineRecipes['platform'], string>

type RenditionGroup = 'video' | 'videoHdr' | 'photo' | 'platform'

/** Its name in `recipe_digests` and its place in `rendition_recipes`. */
interface RenditionRecipe extends DigestedRecipe {
  name: string
  group: RenditionGroup
  kind: string
}

/** The recipes whose files are kept: every rendition, not the readers (probe, pHash) nor the master. */
function renditionRecipes(recipes: PipelineRecipes): RenditionRecipe[] {
  const list: RenditionRecipe[] = []
  for (const kind of VIDEO_DERIVATIVE_KINDS) {
    list.push({ ...recipes.video[kind], name: `video.${kind}`, group: 'video', kind })
    list.push({ ...recipes.videoHdr[kind], name: `video.${kind}.hdr`, group: 'videoHdr', kind })
  }
  for (const kind of PHOTO_DERIVATIVE_KINDS) {
    list.push({ ...recipes.photo[kind], name: `photo.${kind}`, group: 'photo', kind })
  }
  for (const kind of ['kept', 'stripped', 'hdrKept', 'hdrStripped'] as const) {
    list.push({ ...recipes.platform[kind], name: PLATFORM_DIGESTS[kind], group: 'platform', kind })
  }
  return list
}

/** `recipe_digests` of `pipeline_versions`: one digest per output kind. */
export function recipeDigests(recipes: PipelineRecipes): Record<string, string> {
  const digests: Record<string, string> = {
    master: recipes.master.digest,
    'probe.video': recipes.probeVideo.digest,
    'probe.photo': recipes.probePhoto.digest,
    'photo.phash': recipes.photo.phash.digest,
    'photo.probe': recipes.photo.probe.digest,
  }
  for (const { name, digest } of renditionRecipes(recipes)) digests[name] = digest
  return digests
}

/** The recipes with the digests given for their renditions; one that is not named keeps its own. */
function withDigests(recipes: PipelineRecipes, digests: Record<string, string>): PipelineRecipes {
  const next: PipelineRecipes = {
    ...recipes,
    video: { ...recipes.video },
    videoHdr: { ...recipes.videoHdr },
    photo: { ...recipes.photo },
    platform: { ...recipes.platform },
  }
  for (const { name, group, kind, recipe, digest } of renditionRecipes(recipes)) {
    const target = next[group] as Record<string, DigestedRecipe>
    target[kind] = { recipe, digest: digests[name] ?? digest }
  }
  return next
}

/**
 * The version id: a digest of all recipe digests with the tools of this image, stable for one
 * image and settings.
 */
export function pipelineVersionOf(recipes: PipelineRecipes): string {
  return `pv-${sha256Hex(canonicalJson(recipeDigests(recipes))).slice(0, 12)}`
}

/**
 * The digests the renditions of an unchanged profile already go by. A digest covers the profile
 * and the tools (`recipe.ts`), but a newer tool does not spoil a finished file, and rebuilding the
 * library for it took 16 hours on 17–18.11.2026. So a kind keeps the digest of the last version
 * with the same profile, and only a new profile rebuilds. To rebuild on purpose — a tool was
 * broken — change the profile.
 */
async function digestsInUse(tx: Tx, recipes: PipelineRecipes): Promise<Record<string, string>> {
  const { rows } = await tx.execute<{
    recipes: Partial<Record<RenditionGroup, Record<string, { profile?: unknown }>>>
    digests: Record<string, string>
  }>(sql`
    SELECT rendition_recipes AS recipes, recipe_digests AS digests FROM pipeline_versions
     WHERE activated_at IS NOT NULL
     ORDER BY is_current DESC, activated_at DESC`)
  const digests: Record<string, string> = {}
  for (const { name, group, kind, recipe } of renditionRecipes(recipes)) {
    const profile = canonicalJson(recipe.profile)
    const same = rows.find(
      (row) =>
        row.digests[name] && canonicalJson(row.recipes[group]?.[kind]?.profile ?? null) === profile,
    )
    if (same) digests[name] = same.digests[name] as string
  }
  return digests
}

/**
 * The current `pipeline_versions` row of this image (schema §3.1): inserted if new and made
 * current on start of the media roles. Several roles starting at once agree under an advisory
 * lock and take the digests of the row, whoever inserted it; a new profile of one kind rebuilds
 * only that kind (its own digest), a new version of a tool rebuilds nothing (`digestsInUse`).
 */
export async function activatePipelineVersion(
  db: Db,
  versions: ToolVersions,
  own: PipelineRecipes,
): Promise<{ version: string; activated: boolean; recipes: PipelineRecipes }> {
  const version = pipelineVersionOf(own)
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('pipeline_versions', 0))`)
    const { rows } = await tx.execute<{ is_current: boolean; digests: Record<string, string> }>(
      sql`SELECT is_current, recipe_digests AS digests FROM pipeline_versions
           WHERE version = ${version}`,
    )
    const known = rows[0]
    const recipes = withDigests(own, known?.digests ?? (await digestsInUse(tx, own)))
    if (known?.is_current) return { version, activated: false, recipes }
    if (!known) {
      const stored: Record<string, Record<string, Recipe>> = {}
      for (const group of ['video', 'videoHdr', 'photo', 'platform'] as const) {
        stored[group] = Object.fromEntries(
          Object.entries(recipes[group]).map(([kind, r]) => [kind, r.recipe]),
        )
      }
      await tx.execute(sql`
        INSERT INTO pipeline_versions (
          version, ffmpeg, svtav1, libvips, sharp, phash_algo, master_recipe, rendition_recipes,
          recipe_digests
        ) VALUES (
          ${version}, ${versions.ffmpeg}, ${versions.svtav1}, ${versions.libvips},
          ${versions.sharp}, ${versions.phash}, ${JSON.stringify(recipes.master.recipe)}::jsonb,
          ${JSON.stringify(stored)}::jsonb, ${JSON.stringify(recipeDigests(recipes))}::jsonb
        )`)
    }
    await tx.execute(sql`UPDATE pipeline_versions SET is_current = false WHERE is_current`)
    await tx.execute(sql`
      UPDATE pipeline_versions SET is_current = true, activated_at = coalesce(activated_at, now())
       WHERE version = ${version}`)
    return { version, activated: true, recipes }
  })
}

export async function currentPipelineVersion(q: Queryable): Promise<string | null> {
  const { rows } = await q.execute<{ version: string }>(
    sql`SELECT version FROM pipeline_versions WHERE is_current`,
  )
  return rows[0]?.version ?? null
}

export interface MediaEnvOptions {
  db: Db
  store: BlobStore
  lp: number
  owner: string
  log: MediaEnv['log']
  platform?: PlatformProfile
  versions?: ToolVersions
  niceness?: number
  /** Register and activate the version (media roles on start); default true. */
  activate?: boolean
}

export async function createMediaEnv(options: MediaEnvOptions): Promise<MediaEnv> {
  const versions = options.versions ?? (await detectToolVersions())
  const platform = options.platform ?? DEFAULT_PLATFORM_PROFILE
  const own = pipelineRecipes(versions, options.lp, platform)
  const { version: pipelineVersion, recipes } =
    options.activate === false
      ? { version: pipelineVersionOf(own), recipes: own }
      : await activatePipelineVersion(options.db, versions, own)
  return {
    db: options.db,
    store: options.store,
    versions,
    recipes,
    lp: options.lp,
    ...(options.niceness === undefined ? {} : { niceness: options.niceness }),
    platform,
    pipelineVersion,
    owner: options.owner,
    log: options.log,
  }
}

/** Digests the web role needs to find copies in the cache (it runs no media tools). */
export interface PipelineDigests {
  version: string
  platform: string
  platformStripped: string
  platformHdr: string
  platformHdrStripped: string
}

/** No media role has started yet: nothing to look a copy up by. */
export const NO_DIGESTS: PipelineDigests = {
  version: '',
  platform: '',
  platformStripped: '',
  platformHdr: '',
  platformHdrStripped: '',
}

/** Digests of the current `pipeline_versions` row; `null` until a media role has started. */
export async function currentDigests(q: Queryable): Promise<PipelineDigests | null> {
  const { rows } = await q.execute<{ version: string; digests: Record<string, string> }>(sql`
    SELECT version, recipe_digests AS digests FROM pipeline_versions WHERE is_current`)
  const row = rows[0]
  const platform = row?.digests.platform
  const platformStripped = row?.digests['platform.stripped']
  if (!row || !platform || !platformStripped) return null
  return {
    version: row.version,
    platform,
    platformStripped,
    // A row of an older image, until the media roles of the new one have started.
    platformHdr: row.digests['platform.hdr'] ?? platform,
    platformHdrStripped: row.digests['platform.hdr.stripped'] ?? platformStripped,
  }
}

/**
 * The digest a master's platform copy goes by: HDR by its ffprobe row. A master not probed yet
 * counts as SDR; `render` probes it and builds by what it finds (`work/copies.ts`).
 */
export async function platformDigest(
  q: Queryable,
  digests: PipelineDigests,
  master: Buffer,
  stripped: boolean,
): Promise<string> {
  const { rows } = await q.execute<{ hdr: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM blob_probes WHERE sha256 = ${master} AND kind = 'ffprobe' AND is_hdr
    ) AS hdr`)
  if (rows[0]?.hdr) return stripped ? digests.platformHdrStripped : digests.platformHdr
  return stripped ? digests.platformStripped : digests.platform
}
