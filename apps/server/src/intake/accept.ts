import type { AcceptCommand } from '@contentops/contracts/commands/inbox'
import type { AcceptResult } from '@contentops/contracts/domain/inbox'
import { orderTitleOf } from '@contentops/contracts/order-card'
import { setJournalItem, type Tx, values } from '@contentops/db'
import { sql } from 'drizzle-orm'
import { findItem, type ItemRow, publicIdOf } from '../catalog/ids'
import { tagIds } from '../catalog/markup-writes'
import { claimNumber, issueNumber } from '../catalog/numbers'
import { logItemAction, touchItem } from '../catalog/writes'
import type { Actor, ModelScope } from '../context'
import { ApiProblem } from '../errors'
import { readHubOrders } from '../hub-orders/view'
import { linkHubDelivery } from '../hub-orders/writes'
import { materializeClaims } from '../legacy/materialize'
import { linkDuplicates } from '../legacy/promo'
import { handleOf } from '../media/downloads'
import { bindGenerations } from '../media/renditions'
import { lockBlobForReference } from '../media/storage-ops'
import { completeRevision, deliveryMessageAt, markDeliveredParts } from '../orders/writes'
import { raiseCustomCopies } from './custom-copies'
import { aliasOpenDuplicates, resolveAlias } from './fetch'
import { settleGroups } from './group-state'
import { type ExportRole, exportRoleOf, type PackNumber } from './grouping'
import { appendRefusal, newObjectRefusal } from './refusal'
import { fillShotOn, shotOnOfDrafts } from './shot-date'
import { flagOpenCopies, openCandidates } from './video-copies'

/**
 * «Принять» (SPEC §4.1, §6.1, schema §5 «Принятие группы», §9.3): one transaction after the
 * idempotency key — locks in a fixed order (group → drafts → target object → counter → blobs by
 * ascending SHA-256), every file of the group ready (a partial group is refused, never thinned),
 * a number only for a new object and only after the legacy reservation of its type, then the
 * object, files, versions, memberships, aliases and tags, the order delivery when an order is
 * chosen, the drafts resolved and one `action` row. A failure before commit spends no number.
 */

type DbType = values.ContentType
type Role = values.AssetRole

export interface AcceptOptions extends AcceptCommand {
  /** «принято при загрузке»: a web upload with a target accepted by itself. */
  how?: AcceptResult['how']
  /** The role a web upload names itself: processed frames of a set are its `ed` files. */
  role?: Role
  /**
   * The old corpus (SPEC §6.3–6.4): the number the old name keeps (`[PPV-023]` → 23, or the
   * registry's for a typo) instead of the counter's, and the object's origin «импорт».
   */
  legacy?: { number: number | null; promoChannelId?: string | null }
}

/**
 * Exact duplicates inside one group (SPEC §6.2): one file per bytes, the other drafts become
 * aliases of it and need no master of their own (schema §5 «подтверждены дублями»). A twin
 * that is ready keeps the file; the order of the files stays the drafts' order.
 */
function splitTwins(drafts: readonly DraftRow[]): {
  files: DraftRow[]
  twins: { draft: DraftRow; of: DraftRow }[]
} {
  const bytesOf = (draft: DraftRow) => draft.source_hex ?? draft.master_hex
  const keeper = new Map<string, DraftRow>()
  for (const draft of drafts) {
    const bytes = bytesOf(draft)
    if (!bytes) continue
    const kept = keeper.get(bytes)
    if (!kept || (!kept.master_verified && draft.master_verified)) keeper.set(bytes, draft)
  }
  const files: DraftRow[] = []
  const twins: { draft: DraftRow; of: DraftRow }[] = []
  for (const draft of drafts) {
    const bytes = bytesOf(draft)
    const kept = bytes ? keeper.get(bytes) : undefined
    if (kept && kept !== draft) twins.push({ draft, of: kept })
    else files.push(draft)
  }
  return { files, twins }
}

/**
 * «Принять как есть» (SPEC §9.2, schema §9.2 «Принятие»): a broken source — decode errors or
 * truncated — that opens and gave a preview is its own master by the KM's decision, which sets
 * `master_verified_at`. An unreadable source kept no bytes as a master and keeps waiting for a
 * replacement. Returns the drafts taken as they are.
 */
async function takeBrokenAsIs(tx: Tx, model: ModelScope, drafts: DraftRow[]): Promise<number> {
  const failed = drafts.filter((draft) => draft.blocked_reason === 'master_failed')
  if (failed.length === 0) {
    throw blocked('not_broken', 'Принимать как есть нечего: исходник не битый')
  }
  const { rows } = await tx.execute<{ id: string }>(sql`
    UPDATE inbox_drafts d
       SET master_verified_at = now(), master_is_source = true, blocked_reason = NULL, error = NULL,
           updated_at = now(), row_version = row_version + 1
     WHERE d.model_id = ${model.id}::uuid
       AND d.id = ANY (${sql.param(failed.map((draft) => draft.id))}::uuid[])
       AND d.master_sha256 IS NOT NULL AND d.master_sha256 = d.source_sha256
       AND EXISTS (SELECT 1 FROM master_checks c
                    WHERE c.source_sha256 = d.source_sha256
                      AND c.report ->> 'acceptance' = 'accept_as_is_only')
       AND EXISTS (SELECT 1 FROM rendition_generations g
                    WHERE g.input_sha256 = d.source_sha256 AND g.state = 'ready'
                      AND g.kind IN ('preview', 'thumb640'))
    RETURNING d.id`)
  const taken = new Set(rows.map((row) => row.id))
  for (const draft of drafts) {
    if (!taken.has(draft.id)) continue
    draft.blocked_reason = null
    draft.master_verified = true
    // The previews built from the source are the master's now (schema §3.3).
    const bytes = Buffer.from(draft.master_hex as string, 'hex')
    await bindGenerations(tx, bytes, bytes)
  }
  return taken.size
}

interface GroupRow extends Record<string, unknown> {
  id: string
  source_id: string
  proposed_type: DbType | null
  proposed_title: string | null
  proposed_title_en: string | null
  proposed_description: string | null
  proposed_tags: string[] | null
  proposed_ppv_kind: values.PpvKind | null
  proposed_purpose: values.RawPurpose | null
  has_second_person: boolean | null
  custom_order_id: string | null
  /** The hub's order (package N): the accepted CUS becomes its delivery. */
  hub_order_code: string | null
  created_item_id: string | null
  /** «Канал ▾» and «Подборка ▾» of a promo pack (DESIGN §4.8); no collection — a new one. */
  proposed_channel_id: string | null
  proposed_collection_id: string | null
  /** The number the folder's name gives (`PPV-018 Название`, discovery's `evidence.pack`). */
  pack: PackNumber | null
}

interface DraftRow extends Record<string, unknown> {
  id: string
  path: string | null
  byte_size: string | null
  origin: values.DraftOrigin
  master_hex: string | null
  source_hex: string | null
  master_verified: boolean
  blocked_reason: values.DraftBlockedReason | null
  proposed_role: Role | null
  proposed_ordinal: number | null
  target_item_id: string | null
  target_asset_id: string | null
  source_revision_id: string | null
  source_object_id: string | null
  resource_id: string | null
  web_upload_id: string | null
  client_filename: string | null
  media_kind: values.MediaKind | null
  arrived_at: string | null
  /** The length of a clip by its probe: the longest clip of a custom is its master. */
  duration_ms: string | null
}

function blocked(reason: string, message: string, details: Record<string, unknown> = {}) {
  return new ApiProblem('accept_blocked', message, { reason, ...details })
}

export async function lockGroupForDecision(
  tx: Tx,
  model: ModelScope,
  groupId: string,
): Promise<GroupRow> {
  const { rows } = await tx.execute<GroupRow>(sql`
    SELECT g.id, g.source_id, g.proposed_type, g.proposed_title, g.proposed_title_en,
           g.proposed_description, g.proposed_tags, g.proposed_ppv_kind, g.proposed_purpose,
           g.has_second_person, g.custom_order_id, g.hub_order_code, g.proposed_channel_id, g.proposed_collection_id,
           g.evidence -> 'pack' AS pack,
           (SELECT i.id FROM content_items i
             WHERE i.model_id = g.model_id AND i.created_from_group_id = g.id) AS created_item_id
      FROM inbox_groups g
     WHERE g.model_id = ${model.id}::uuid AND g.id = ${groupId}::uuid
     FOR UPDATE OF g`)
  const [group] = rows
  if (!group) throw new ApiProblem('not_found', 'Такой группы нет')
  return group
}

/** Unresolved drafts of the group under their row locks, in id order. */
export async function lockOpenDrafts(
  tx: Tx,
  model: ModelScope,
  groupId: string,
): Promise<DraftRow[]> {
  const { rows } = await tx.execute<DraftRow>(sql`
    SELECT d.id, d.path, d.byte_size, d.origin, encode(d.master_sha256, 'hex') AS master_hex,
           encode(d.source_sha256, 'hex') AS source_hex, d.master_verified_at IS NOT NULL AS master_verified,
           d.blocked_reason, d.proposed_role, d.proposed_ordinal, d.target_item_id,
           d.target_asset_id, d.source_revision_id, r.source_object_id, o.resource_id,
           d.web_upload_id, u.client_filename,
           coalesce(b.media_kind, sb.media_kind, CASE
             WHEN d.path ~* '\\.(mp4|mov|m4v|avi|mkv|webm|mts|m2ts|3gp|hevc)$' THEN 'video' ELSE 'image' END
           ) AS media_kind,
           coalesce(r.remote_created_at, u.completed_at, d.discovered_at) AS arrived_at,
           (SELECT max(p.duration_ms) FROM blob_probes p
             WHERE p.kind = 'ffprobe' AND p.sha256 IN (d.source_sha256, d.master_sha256))::text
             AS duration_ms
      FROM inbox_drafts d
      LEFT JOIN source_revisions r ON r.model_id = d.model_id AND r.id = d.source_revision_id
      LEFT JOIN source_objects o ON o.model_id = r.model_id AND o.id = r.source_object_id
      LEFT JOIN web_uploads u ON u.model_id = d.model_id AND u.id = d.web_upload_id
      LEFT JOIN blobs b ON b.sha256 = d.master_sha256
      LEFT JOIN blobs sb ON sb.sha256 = d.source_blob_sha256
     WHERE d.model_id = ${model.id}::uuid AND d.group_id = ${groupId}::uuid AND d.state <> 'resolved'
     ORDER BY d.id
     FOR UPDATE OF d`)
  return rows
}

/**
 * Places of the open drafts in the order the group shows on the screen (`inbox-view.ts`,
 * `draft-files.ts`): a person's reorder first, then the path. The locks stay in id order.
 */
async function shownOrder(
  tx: Tx,
  model: ModelScope,
  groupId: string,
): Promise<Map<string, number>> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT d.id FROM inbox_drafts d
     WHERE d.model_id = ${model.id}::uuid AND d.group_id = ${groupId}::uuid AND d.state <> 'resolved'
     ORDER BY d.proposed_ordinal NULLS LAST, d.path, d.id`)
  return new Map(rows.map((row, index) => [row.id, index]))
}

/** A role the file asks for: a person's choice on the screen, else its export name. */
interface WantedRole {
  role: Role
  ordinal: number | null
  /** `_NN_` of an export name: the place in the order of showing. */
  position: number | null
  /** The export name says it: the file takes its place in the order of the names. */
  named: boolean
}

const VIDEO_ROLES = new Set<Role>(['master', 'teaser', 'clip'])
const PHOTO_ROLES = new Set<Role>(['pic', 'ed', 'thumb'])

function fileName(draft: DraftRow): string {
  return (draft.client_filename ?? draft.path ?? '').split('/').at(-1) ?? ''
}

/**
 * Roles the files of a new object ask for (SPEC §6.3, naming §5): the role a person set on the
 * screen, else the one the export name of the file — or of a twin with its bytes — says
 * (`PPV-018_slug_teaser__0m14s.mp4`, `SXT-002_04_clip01.mov`). Only a role the type owns and the
 * file's media takes counts; a single role (`master`, `teaser`) and a numbered one (`pic07`)
 * go to the first file that asks for it.
 */
function wantedRoles(
  type: DbType,
  files: readonly DraftRow[],
  twins: readonly { draft: DraftRow; of: DraftRow }[],
): Map<string, WantedRole> {
  const named = new Map<string, ExportRole>()
  for (const draft of [...files, ...twins.map((twin) => twin.draft)]) {
    const role = exportRoleOf(fileName(draft))
    const keeper = twins.find((twin) => twin.draft === draft)?.of ?? draft
    if (role && !named.has(keeper.id)) named.set(keeper.id, role)
  }
  const wanted = new Map<string, WantedRole>()
  const taken = new Set<string>()
  for (const draft of files) {
    const name = named.get(draft.id)
    const role = draft.proposed_role ?? name?.role ?? null
    if (!role || !rolesFits(type, role)) continue
    const video = draft.media_kind === 'video'
    if ((VIDEO_ROLES.has(role) && !video) || (PHOTO_ROLES.has(role) && video)) continue
    const fromName = draft.proposed_role === null || draft.proposed_role === name?.role
    const ordinal = ORDINAL_ROLES.has(role) && fromName ? (name?.ordinal ?? null) : null
    const slot = ORDINAL_ROLES.has(role) ? (ordinal === null ? null : `${role}${ordinal}`) : role
    if (slot !== null && taken.has(slot)) continue
    if (slot !== null) taken.add(slot)
    wanted.set(draft.id, {
      role,
      ordinal,
      position: fromName ? (name?.position ?? null) : null,
      named: fromName && name !== undefined,
    })
  }
  return wanted
}

/** Files that name their place go first in that order: position, role, number of the role. */
const ROLE_RANK: Role[] = ['master', 'teaser', 'pic', 'clip', 'raw', 'ed', 'thumb', 'cap']

function byWantedOrder(wanted: ReadonlyMap<string, WantedRole>) {
  const rank = (draft: DraftRow): [number, number, number, number] => {
    const one = wanted.get(draft.id)
    if (!one?.named) return [1, 0, 0, 0]
    return [0, one.position ?? 0, ROLE_RANK.indexOf(one.role), one.ordinal ?? 0]
  }
  return (left: DraftRow, right: DraftRow) => {
    const a = rank(left)
    const b = rank(right)
    for (let i = 0; i < a.length; i++) {
      const delta = (a[i] as number) - (b[i] as number)
      if (delta !== 0) return delta
    }
    return 0
  }
}

/**
 * Roles of the files of a new object by its type (naming §3, `values.rolesByType`): first what
 * the files ask for (`wantedRoles`), then the rest by the rule of the type — the largest video
 * of a PPV is its master, the next its teaser.
 */
function rolesFor(
  type: DbType,
  drafts: readonly DraftRow[],
  promo = false,
  wanted: ReadonlyMap<string, WantedRole> = new Map(),
): Map<string, Role> {
  const videos = drafts.filter((draft) => draft.media_kind === 'video')
  const photos = drafts.filter((draft) => draft.media_kind !== 'video')
  const roles = new Map<string, Role>()
  const refused = newObjectRefusal(type, videos.length, photos.length)
  if (refused) throw blocked(refused.reason, refused.message)
  if (type === 'PRM' && !promo) throw blocked('promo_channel', 'Сначала выберите канал')
  for (const [id, one] of wanted) roles.set(id, one.role)
  const taken = new Set(roles.values())
  const restVideos = videos.filter((draft) => !roles.has(draft.id))
  const restPhotos = photos.filter((draft) => !roles.has(draft.id))
  const bySize = [...restVideos].sort((a, b) => Number(b.byte_size ?? 0) - Number(a.byte_size ?? 0))
  switch (type) {
    case 'PPV': {
      const free = (['master', 'teaser'] as const).filter((role) => !taken.has(role))
      for (const [index, draft] of bySize.entries()) roles.set(draft.id, free[index] ?? 'teaser')
      for (const draft of restPhotos) roles.set(draft.id, 'pic')
      break
    }
    case 'CUS': {
      // One card answered in several clips (SPEC §6.1): the longest is the master — the montage
      // of the parts when there is one — the others are its parts.
      const byLength = [...restVideos].sort(
        (a, b) =>
          Number(b.duration_ms ?? 0) - Number(a.duration_ms ?? 0) ||
          Number(b.byte_size ?? 0) - Number(a.byte_size ?? 0),
      )
      for (const [index, draft] of byLength.entries()) {
        roles.set(draft.id, index === 0 && !taken.has('master') ? 'master' : 'clip')
      }
      for (const draft of restPhotos) roles.set(draft.id, 'pic')
      break
    }
    case 'FYP':
      if (restVideos[0]) roles.set(restVideos[0].id, 'master')
      break
    case 'SET':
      for (const draft of restPhotos) roles.set(draft.id, 'raw')
      break
    case 'SXT':
    case 'LIFE':
    case 'PRM':
      // A collection of its channel (SPEC §6.3, §7.1): a folder of `9. SMM`, a past one of the
      // old disk, or a pack the KM gave a channel — its own files are clips and photos.
      for (const draft of restVideos) roles.set(draft.id, 'clip')
      for (const draft of restPhotos) roles.set(draft.id, 'pic')
      break
    case 'RAW':
      for (const draft of [...restVideos, ...restPhotos]) roles.set(draft.id, 'raw')
      break
  }
  return roles
}

/**
 * The number a pack's name gives (SPEC §6.4, `PPV-018 Название`): kept while the counter has not
 * reached it — whoever named the pack took the next number; a number the counter already gave
 * or reserved goes to the counter's next, and the journal says the name's number was taken.
 */
async function packNumber(
  tx: Tx,
  modelId: string,
  type: DbType,
  pack: PackNumber | null,
): Promise<{ number: number | null; taken: string | null }> {
  if (!pack || pack.type !== type) return { number: null, taken: null }
  const { rows } = await tx.execute<{ next: number }>(sql`
    SELECT next_number AS next FROM id_counters
     WHERE model_id = ${modelId}::uuid AND type = ${type} AND legacy_reserved_at IS NOT NULL
     FOR UPDATE`)
  const next = rows[0]?.next
  if (next === undefined) return { number: null, taken: null }
  if (pack.number >= next) return { number: pack.number, taken: null }
  return { number: null, taken: publicIdOf(type, pack.number) }
}

/** Role of a file added to an existing object by «Дополнить…». */
function appendRole(type: DbType, draft: DraftRow, extend: AcceptCommand['extend']): Role {
  if (extend?.role === 'teaser') return 'teaser'
  if (extend?.role === 'master_version') return 'master'
  const video = draft.media_kind === 'video'
  const refused = appendRefusal(type, video ? 1 : 0)
  if (refused) throw blocked(refused.reason, refused.message)
  switch (type) {
    case 'SET':
      return 'raw'
    case 'RAW':
      return 'raw'
    case 'SXT':
    case 'LIFE':
      return video ? 'clip' : 'pic'
    case 'PPV':
    case 'CUS':
      return video ? 'master' : 'pic'
    case 'FYP':
      if (!video) throw blocked('video_in_set', 'В фуп добавляется только ролик')
      return 'master'
    case 'PRM':
      // Material shot for the channel joins the chosen collection as its own files (SPEC §7.1).
      return video ? 'clip' : 'pic'
  }
}

const { rolesByType } = values
const ORDINAL_ROLES = new Set<Role>(['pic', 'raw', 'ed', 'clip'])

function rolesFits(type: DbType, role: Role): boolean {
  return (rolesByType[type] as readonly Role[]).includes(role)
}

/** The owned membership `role<ordinal>` of an object: live asset, or the handle is taken. */
async function ownedAsset(tx: Tx, modelId: string, itemId: string, role: Role, ordinal: number) {
  const { rows } = await tx.execute<{ asset_id: string; removed: boolean }>(sql`
    SELECT asset_id, removed_at IS NOT NULL AS removed FROM item_memberships
     WHERE model_id = ${modelId}::uuid AND item_id = ${itemId}::uuid AND kind = 'owned'
       AND role = ${role} AND ordinal = ${ordinal} AND variant_no = 0`)
  const row = rows[0]
  if (!row) return null
  return { live: row.removed ? null : row.asset_id, taken: true }
}

/** «Обработанный кадр ← исходный» (provenance `processed_from`): `ed07` from `raw07`. */
async function processedFrom(
  tx: Tx,
  modelId: string,
  itemId: string,
  ordinal: number,
  childVersionId: string,
  actor: Actor,
) {
  await tx.execute(sql`
    INSERT INTO provenance (model_id, relation, child_version_id, parent_version_id, basis, created_by)
    SELECT m.model_id, 'processed_from', ${childVersionId}::uuid, a.current_version_id,
           'processed_frame', ${actor.id}::uuid
      FROM item_memberships m
      JOIN assets a ON a.model_id = m.model_id AND a.id = m.asset_id
     WHERE m.model_id = ${modelId}::uuid AND m.item_id = ${itemId}::uuid AND m.kind = 'owned'
       AND m.role = 'raw' AND m.ordinal = ${ordinal} AND m.removed_at IS NULL
    ON CONFLICT DO NOTHING`)
}

interface ItemRef {
  id: string
  type: DbType
  number: number
}

async function nextOrdinals(tx: Tx, modelId: string, itemId: string): Promise<Map<Role, number>> {
  const { rows } = await tx.execute<{ role: Role; max: number | null }>(sql`
    SELECT role, max(ordinal) AS max FROM item_memberships
     WHERE model_id = ${modelId}::uuid AND item_id = ${itemId}::uuid AND kind = 'owned'
     GROUP BY role`)
  return new Map(rows.map((row) => [row.role, row.max ?? 0]))
}

async function nextPosition(tx: Tx, modelId: string, itemId: string): Promise<number> {
  const { rows } = await tx.execute<{ max: number | null }>(sql`
    SELECT max(display_position) AS max FROM item_memberships
     WHERE model_id = ${modelId}::uuid AND item_id = ${itemId}::uuid`)
  return (rows[0]?.max ?? 0) + 1
}

/** The owned live membership of a role without an ordinal (`master`, `teaser`) of an object. */
async function singleRoleAsset(tx: Tx, modelId: string, itemId: string, role: Role) {
  const { rows } = await tx.execute<{ asset_id: string }>(sql`
    SELECT asset_id FROM item_memberships
     WHERE model_id = ${modelId}::uuid AND item_id = ${itemId}::uuid AND kind = 'owned'
       AND role = ${role} AND variant_no = 0 AND removed_at IS NULL`)
  return rows[0]?.asset_id ?? null
}

interface CreatedFile {
  draftId: string
  versionId: string
  assetId: string
  membershipId: string | null
  handle: string
  media: values.MediaKind
}

/**
 * Duration and frame size of a version: the master's own probe, else its source's — an encode
 * keeps both, and `encode_master` stores the probe of the source only.
 */
async function probeOf(tx: Tx, master: Buffer, source: Buffer | null) {
  const { rows } = await tx.execute<{
    duration_ms: string | null
    width: number | null
    height: number | null
  }>(sql`
    SELECT duration_ms, width, height FROM blob_probes
     WHERE sha256 = ${master} OR sha256 = ${source ?? master}
     ORDER BY sha256 = ${master} DESC, kind, computed_at DESC LIMIT 1`)
  return rows[0] ?? { duration_ms: null, width: null, height: null }
}

/** A new version of `assetId` (or a new asset with its first version) from a draft's master. */
async function writeVersion(
  tx: Tx,
  modelId: string,
  draft: DraftRow,
  actor: Actor,
  target: { assetId: string } | { itemId: string; media: values.MediaKind },
): Promise<{ assetId: string; versionId: string }> {
  const master = Buffer.from(draft.master_hex as string, 'hex')
  const source = draft.source_hex ? Buffer.from(draft.source_hex, 'hex') : null
  const probe = await probeOf(tx, master, source)
  const { rows: ids } = await tx.execute<{ asset: string; version: string }>(
    sql`SELECT uuidv7() AS asset, uuidv7() AS version`,
  )
  const fresh = ids[0] as { asset: string; version: string }
  let assetId: string
  let versionNo = 1
  if ('assetId' in target) {
    assetId = target.assetId
    const { rows } = await tx.execute<{ next: number }>(sql`
      SELECT coalesce(max(version_no), 0) + 1 AS next FROM asset_versions
       WHERE model_id = ${modelId}::uuid AND asset_id = ${assetId}::uuid`)
    versionNo = rows[0]?.next ?? 1
  } else {
    assetId = fresh.asset
    await tx.execute(sql`
      INSERT INTO assets (model_id, id, created_in_item_id, media_kind, current_version_id, created_by)
      VALUES (${modelId}::uuid, ${assetId}::uuid, ${target.itemId}::uuid, ${target.media},
              ${fresh.version}::uuid, ${actor.id}::uuid)`)
  }
  await tx.execute(sql`
    INSERT INTO asset_versions (
      model_id, id, asset_id, version_no, master_sha256, source_sha256, source_revision_id,
      duration_ms, width, height, created_by
    ) VALUES (
      ${modelId}::uuid, ${fresh.version}::uuid, ${assetId}::uuid, ${versionNo}, ${master},
      ${source}, ${draft.source_revision_id}::uuid, ${probe.duration_ms}, ${probe.width},
      ${probe.height}, ${actor.id}::uuid
    )`)
  if ('assetId' in target) {
    await tx.execute(sql`
      UPDATE assets SET current_version_id = ${fresh.version}::uuid
       WHERE model_id = ${modelId}::uuid AND id = ${assetId}::uuid`)
  }
  return { assetId, versionId: fresh.version }
}

/** Old paths, the id at the source and the uploaded name stay findable (naming §9). */
async function writeAliases(
  tx: Tx,
  modelId: string,
  draft: DraftRow,
  assetId: string,
  actor: Actor,
) {
  if (draft.source_object_id) {
    await tx.execute(sql`
      INSERT INTO aliases (model_id, kind, value_raw, asset_id, source_object_id, created_by)
      SELECT model_id, 'legacy_path', path_raw, ${assetId}::uuid, source_object_id, ${actor.id}::uuid
        FROM source_paths
       WHERE model_id = ${modelId}::uuid AND source_object_id = ${draft.source_object_id}::uuid
      ON CONFLICT DO NOTHING`)
  }
  if (draft.resource_id) {
    await tx.execute(sql`
      INSERT INTO aliases (model_id, kind, value_raw, asset_id, source_object_id, created_by)
      VALUES (${modelId}::uuid, 'resource_id', ${draft.resource_id}, ${assetId}::uuid,
              ${draft.source_object_id}::uuid, ${actor.id}::uuid)
      ON CONFLICT DO NOTHING`)
  }
  if (draft.client_filename) {
    await tx.execute(sql`
      INSERT INTO aliases (model_id, kind, value_raw, asset_id, created_by)
      VALUES (${modelId}::uuid, 'legacy_name', ${draft.client_filename}, ${assetId}::uuid, ${actor.id}::uuid)
      ON CONFLICT DO NOTHING`)
  }
}

async function addMembership(
  tx: Tx,
  modelId: string,
  item: ItemRef,
  assetId: string,
  role: Role,
  ordinal: number | null,
  position: number,
  actor: Actor,
): Promise<string> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    INSERT INTO item_memberships (
      model_id, item_id, item_type, asset_id, kind, role, ordinal, display_position, added_by
    ) VALUES (
      ${modelId}::uuid, ${item.id}::uuid, ${item.type}, ${assetId}::uuid, 'owned', ${role},
      ${ordinal}, ${position}, ${actor.id}::uuid
    )
    RETURNING id`)
  return (rows[0] as { id: string }).id
}

function nextStep(type: DbType): string | null {
  switch (type) {
    case 'SET':
      return 'Отобрать кадры'
    case 'RAW':
    case 'PRM':
      return null
    default:
      return 'В план'
  }
}

/** The title of an order, as the orders API words it (from its brief). */
async function orderTitle(tx: Tx, modelId: string, orderId: string): Promise<string | null> {
  const { rows } = await tx.execute<{ brief: string }>(sql`
    SELECT brief FROM custom_orders WHERE model_id = ${modelId}::uuid AND id = ${orderId}::uuid`)
  return rows[0] ? orderTitleOf(rows[0].brief) || null : null
}

/** The title of a hub order (its task's first line), from the last read of the hub. */
async function hubOrderTitle(tx: Tx, modelId: string, code: string): Promise<string | null> {
  const order = (await readHubOrders(tx, modelId)).orders.find((one) => one.code === code)
  return order?.what || null
}

/** The open order a CUS was delivered for: its latest live delivery; closed orders take none. */
async function openOrderOf(tx: Tx, modelId: string, itemId: string): Promise<string | null> {
  const { rows } = await tx.execute<{ order_id: string }>(sql`
    SELECT d.order_id FROM custom_order_deliveries d
      JOIN custom_orders o ON o.model_id = d.model_id AND o.id = d.order_id
     WHERE d.model_id = ${modelId}::uuid AND d.item_id = ${itemId}::uuid AND d.retracts_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM custom_order_deliveries r WHERE r.retracts_id = d.id)
       AND o.status NOT IN ('closed', 'cancelled')
     ORDER BY d.linked_at DESC, d.id DESC
     LIMIT 1`)
  return rows[0]?.order_id ?? null
}

/**
 * When the files of a group were delivered for its order (SPEC §8.2): the Telegram message of the
 * delivery — the model's line the rule matched (`evidence_refs` of the group's order candidate)
 * or that names a file or the folder of the group — else the time the files came to the source.
 */
async function deliveredAtOf(
  tx: Tx,
  modelId: string,
  orderId: string,
  groupId: string,
  drafts: readonly DraftRow[],
): Promise<string | null> {
  const { rows } = await tx.execute<{ ref: string; title: string | null }>(sql`
    SELECT r.ref, g.proposed_title AS title
      FROM inbox_groups g
      LEFT JOIN LATERAL (
        SELECT jsonb_array_elements_text(c.evidence_refs) AS ref
          FROM inbox_draft_candidates c
          JOIN inbox_drafts d ON d.model_id = c.model_id AND d.id = c.draft_id
         WHERE c.model_id = g.model_id AND d.group_id = g.id AND c.kind = 'order'
           AND c.order_id = ${orderId}::uuid AND c.dismissed_at IS NULL
      ) r ON true
     WHERE g.model_id = ${modelId}::uuid AND g.id = ${groupId}::uuid`)
  const names = [
    ...drafts.map((draft) =>
      fileName(draft)
        .replace(/\.[\p{L}\p{N}]{2,5}$/u, '')
        .trim(),
    ),
    ...(rows[0]?.title ? [rows[0].title] : []),
  ]
  const message = await deliveryMessageAt(tx, modelId, orderId, {
    refs: rows.map((row) => row.ref),
    names,
  })
  return (
    message ??
    drafts
      .map((draft) => draft.arrived_at)
      .filter((at): at is string => at !== null)
      .sort()[0] ??
    null
  )
}

/**
 * Sealed composition of the delivered versions and the delivery rows of the order (§8.2), for
 * the parts the order has: photos that came with the video of an order without photos stay in
 * the CUS as a bonus, no delivery — as «Привязать сдачу…» does. Returns the delivery of the
 * video, if any.
 */
async function recordDelivery(
  tx: Tx,
  modelId: string,
  orderId: string,
  groupId: string,
  item: ItemRef,
  files: readonly CreatedFile[],
  drafts: readonly DraftRow[],
  actor: Actor,
): Promise<string | null> {
  const { rows: orders } = await tx.execute<{ expects_video: boolean; expects_photos: boolean }>(
    sql`SELECT expects_video, expects_photos FROM custom_orders
         WHERE model_id = ${modelId}::uuid AND id = ${orderId}::uuid`,
  )
  const order = orders[0]
  const parts = (['video', 'photos'] as const).flatMap((part) => {
    const ordered = part === 'video' ? order?.expects_video : order?.expects_photos
    const chosen = files.filter((file) => (part === 'video') === (file.media === 'video'))
    return ordered && chosen.length > 0 ? [{ part, chosen }] : []
  })
  if (parts.length === 0) return null
  let video: string | null = null
  const deliveredAt = await deliveredAtOf(tx, modelId, orderId, groupId, drafts)
  for (const { part, chosen } of parts) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO asset_manifests (model_id, purpose, origin_item_id, entry_count, created_by)
      VALUES (${modelId}::uuid, 'submission', ${item.id}::uuid, ${chosen.length}, ${actor.id}::uuid)
      RETURNING id`)
    const manifestId = (rows[0] as { id: string }).id
    for (const [index, file] of chosen.entries()) {
      await tx.execute(sql`
        INSERT INTO asset_manifest_entries (
          model_id, manifest_id, position, item_id, membership_id, asset_id, asset_version_id,
          handle_snapshot
        ) VALUES (
          ${modelId}::uuid, ${manifestId}::uuid, ${index + 1}, ${item.id}::uuid,
          ${file.membershipId}::uuid, ${file.assetId}::uuid, ${file.versionId}::uuid, ${file.handle}
        )`)
    }
    const { rows: delivered } = await tx.execute<{ id: string }>(sql`
      INSERT INTO custom_order_deliveries (
        model_id, order_id, part, item_id, manifest_id, delivered_at, basis, draft_id, linked_by
      ) VALUES (
        ${modelId}::uuid, ${orderId}::uuid, ${part}, ${item.id}::uuid, ${manifestId}::uuid,
        coalesce(${deliveredAt}::timestamptz, now()),
        ${JSON.stringify({ chosen: 'intake', files: chosen.length })}::jsonb,
        ${chosen[0]?.draftId ?? null}::uuid, ${actor.id}::uuid
      )
      RETURNING id`)
    if (part === 'video') video = delivered[0]?.id ?? null
  }
  return video
}

/**
 * «Похоже на исправление CUS-195» (SPEC §8.2, DESIGN §6.6): the rule found the order of the
 * group delivered with a revision still open — the custom the files fix and that revision.
 */
async function fixOfGroup(
  tx: Tx,
  modelId: string,
  groupId: string,
): Promise<{ publicId: string; revisionId: string } | null> {
  const { rows } = await tx.execute<{ public_id: string; revision_id: string }>(sql`
    SELECT public_item_id(i.type, i.number) AS public_id, c.signals ->> 'revision_id' AS revision_id
      FROM inbox_draft_candidates c
      JOIN inbox_drafts d ON d.model_id = c.model_id AND d.id = c.draft_id
      JOIN content_items i ON i.model_id = c.model_id AND i.id = c.item_id AND i.type = 'CUS'
      JOIN inbox_groups g ON g.model_id = d.model_id AND g.id = d.group_id
     WHERE c.model_id = ${modelId}::uuid AND d.group_id = ${groupId}::uuid
       AND d.state <> 'resolved' AND c.kind = 'existing_item' AND c.dismissed_at IS NULL
       AND c.signals ? 'revision_id' AND c.order_id = g.custom_order_id
     LIMIT 1`)
  const row = rows[0]
  return row ? { publicId: row.public_id, revisionId: row.revision_id } : null
}

/**
 * The live object an earlier decision named: the object that now holds the file (a file moves
 * with «Перенести в…», «Слить»), else the object a merged or retyped one lives on in.
 */
async function liveObjectOf(
  tx: Tx,
  modelId: string,
  itemId: string,
  assetId: string | null,
): Promise<string | null> {
  const { rows } = await tx.execute<{ public_id: string }>(sql`
    WITH RECURSIVE chain (id, merged_into_item_id, deleted_at, type, number, depth) AS (
      SELECT i.id, i.merged_into_item_id, i.deleted_at, i.type, i.number, 0
        FROM content_items i
       WHERE i.model_id = ${modelId}::uuid
         AND i.id = coalesce(
           (SELECT m.item_id FROM item_memberships m
             WHERE m.model_id = ${modelId}::uuid AND m.asset_id = ${assetId}::uuid
               AND m.kind = 'owned' AND m.removed_at IS NULL),
           ${itemId}::uuid)
      UNION ALL
      SELECT c.id, c.merged_into_item_id, c.deleted_at, c.type, c.number, chain.depth + 1
        FROM content_items c JOIN chain ON c.id = chain.merged_into_item_id
       WHERE c.model_id = ${modelId}::uuid AND chain.depth < 20
    )
    SELECT public_item_id(type, number) AS public_id FROM chain
     ORDER BY deleted_at IS NULL DESC, depth DESC
     LIMIT 1`)
  return rows[0]?.public_id ?? null
}

export async function acceptGroup(
  tx: Tx,
  model: ModelScope,
  actor: Actor,
  groupId: string,
  options: AcceptOptions,
): Promise<AcceptResult> {
  const group = await lockGroupForDecision(tx, model, groupId)
  const drafts = await lockOpenDrafts(tx, model, groupId)
  if (drafts.length === 0) throw new ApiProblem('case_resolved', 'Группа уже решена')
  const asIs = options.as_is ? await takeBrokenAsIs(tx, model, drafts) : 0
  const stuck = drafts.find((draft) => draft.blocked_reason)
  if (stuck) {
    throw blocked(stuck.blocked_reason as string, 'Сначала примите решение по группе')
  }
  // ◆ «Похоже на ролик» another question hid until now (SPEC §6.2): asked before the accept.
  const [asked] = await openCandidates(
    tx,
    model.id,
    drafts.map((draft) => draft.id),
  )
  if (asked) {
    throw blocked('video_copy', 'Сначала ответьте: копия или отдельный объект', { file_key: asked })
  }
  const { files, twins } = splitTwins(drafts)
  // The object takes the order the group shows in «Приехало», a person's reorder included.
  const shown = await shownOrder(tx, model, groupId)
  files.sort((a, b) => (shown.get(a.id) ?? 0) - (shown.get(b.id) ?? 0))
  const notReady = files.filter((draft) => !draft.master_verified || !draft.master_hex)
  if (notReady.length > 0) {
    // A partial group is refused, never thinned (schema §5).
    throw blocked('not_ready', 'Не все файлы готовы: мастер ещё не проверен', {
      files: notReady.length,
    })
  }

  // The target object: «Дополнить…», a new revision of an accepted file, or the object this
  // group already made.
  const draftTarget = drafts.find((draft) => draft.target_item_id)?.target_item_id ?? null
  // «Принять как исправление»: the files are a new master version of the custom they fix.
  const fix =
    !options.extend && options.as !== 'separate' && !draftTarget && !group.created_item_id
      ? await fixOfGroup(tx, model.id, group.id)
      : null
  const extend =
    options.extend ?? (fix ? { item_id: fix.publicId, role: 'master_version' as const } : null)
  let target: ItemRow | null = null
  if (extend) {
    target = await findItem(tx, model, extend.item_id, { lock: true })
  } else if (options.as !== 'separate' && (draftTarget || group.created_item_id)) {
    const asset = drafts.find((draft) => draft.target_item_id)?.target_asset_id ?? null
    const live = await liveObjectOf(
      tx,
      model.id,
      (draftTarget ?? group.created_item_id) as string,
      draftTarget ? asset : null,
    )
    if (live) target = await findItem(tx, model, live, { lock: true })
  } else if (group.proposed_type === 'PRM' && group.proposed_collection_id) {
    // «Подборка: PRM-015»: the pack fills the chosen collection («+ в PRM-015», DESIGN §4.8).
    const { rows } = await tx.execute<{ public_id: string }>(sql`
      SELECT public_item_id(type, number) AS public_id FROM content_items
       WHERE model_id = ${model.id}::uuid AND id = ${group.proposed_collection_id}::uuid
         AND type = 'PRM' AND deleted_at IS NULL`)
    if (!rows[0]) throw blocked('promo_collection', 'Такой подборки больше нет — выберите другую')
    target = await findItem(tx, model, rows[0].public_id, { lock: true })
  }
  const type = target ? target.type : group.proposed_type
  if (!type) throw blocked('needs_type', 'Сначала выберите тип')
  if (!target && group.created_item_id && options.as === 'separate') {
    // One group makes one object (schema §4): «Отдельным объектом» is a split first.
    throw blocked('separate', 'Сначала вынесите файлы в отдельную группу')
  }
  const channelId = options.legacy?.promoChannelId ?? group.proposed_channel_id
  const wanted = target ? new Map<string, WantedRole>() : wantedRoles(type, files, twins)
  const roles = target ? null : rolesFor(type, files, Boolean(channelId), wanted)
  // Files that name their place are shown in that order (naming §5).
  if (!target) files.sort(byWantedOrder(wanted))

  // Bytes by ascending SHA-256 (schema §9.3): two accepts over shared bytes never deadlock.
  const masters = [...new Set(files.map((draft) => draft.master_hex as string))].sort()
  for (const hex of masters) {
    if (!(await lockBlobForReference(tx, hex))) {
      throw blocked('bytes_missing', 'Байтов мастера нет на месте', { sha256: hex })
    }
  }

  let item: ItemRef
  let how: AcceptResult['how']
  let packTaken: string | null = null
  // The day of shooting from EXIF of the accepted bytes (SPEC §6.3); a promo collection has none.
  const shotOn =
    type === 'PRM'
      ? null
      : await shotOnOfDrafts(
          tx,
          model.id,
          files.map((draft) => draft.id),
        )
  if (target) {
    item = { id: target.id, type: target.type, number: target.number }
    how = options.how ?? (fix ? 'fix' : 'extend')
    await setJournalItem(tx, item.id)
    await fillShotOn(tx, model.id, item.id, shotOn)
  } else {
    const fromPack = options.legacy ? null : await packNumber(tx, model.id, type, group.pack)
    packTaken = fromPack?.taken ?? null
    const kept = options.legacy?.number ?? fromPack?.number ?? null
    const number = kept ?? (await issueNumber(tx, model.id, type))
    if (kept !== null) await claimNumber(tx, model.id, type, kept)
    // A delivery without its own title is called as the order is (DESIGN §6.6: the PPV made
    // from it later takes this title without typing).
    const title =
      group.proposed_title ??
      (type === 'CUS' && group.custom_order_id
        ? await orderTitle(tx, model.id, group.custom_order_id)
        : type === 'CUS' && group.hub_order_code
          ? await hubOrderTitle(tx, model.id, group.hub_order_code)
          : null)
    const { rows } = await tx.execute<{ id: string }>(sql`
      INSERT INTO content_items (
        model_id, type, number, title, title_en, description, ppv_kind, raw_purpose,
        has_second_person, name_in_media, created_from_group_id, origin, created_by,
        promo_channel_id, shot_on
      ) VALUES (
        ${model.id}::uuid, ${type}, ${number}, ${title}, ${group.proposed_title_en},
        ${group.proposed_description},
        ${type === 'PPV' ? (group.proposed_ppv_kind ?? 'bundle') : null},
        ${type === 'RAW' ? (group.proposed_purpose ?? 'unknown') : null},
        ${group.has_second_person}, ${type === 'CUS' ? 'unknown' : null},
        ${group.id}::uuid, ${options.legacy ? 'import' : 'intake'}, ${actor.id}::uuid,
        ${type === 'PRM' ? channelId : null}::uuid,
        ${shotOn}::date
      )
      RETURNING id`)
    item = { id: (rows[0] as { id: string }).id, type, number }
    how = options.how ?? (group.custom_order_id || group.hub_order_code ? 'delivery' : 'new')
    await setJournalItem(tx, item.id)
  }

  const ordinals = await nextOrdinals(tx, model.id, item.id)
  // Numbers the names give (`pic07`) are theirs; the other files of the role come after them.
  for (const one of wanted.values()) {
    if (one.ordinal !== null) {
      ordinals.set(one.role, Math.max(ordinals.get(one.role) ?? 0, one.ordinal))
    }
  }
  let position = await nextPosition(tx, model.id, item.id)
  const created: CreatedFile[] = []
  for (const draft of files) {
    const media: values.MediaKind = draft.media_kind ?? 'image'
    // A role the draft already carries (a processed frame bound to its source) wins when it
    // fits the type of the object.
    const proposed =
      !roles && draft.proposed_role && rolesFits(type, draft.proposed_role)
        ? draft.proposed_role
        : null
    const role = roles
      ? (roles.get(draft.id) as Role)
      : (proposed ?? options.role ?? appendRole(type, draft, extend))
    // `ed07` is the processed version of `raw07` (naming §3): the same number, and a second
    // processed version of that frame is a new version of the same file.
    const bound = role === 'ed' && draft.proposed_ordinal !== null ? draft.proposed_ordinal : null
    const sameFrame = bound !== null ? await ownedAsset(tx, model.id, item.id, 'ed', bound) : null
    // New bytes of a file that is already here: a new version of that file.
    const existing =
      draft.target_asset_id ??
      sameFrame?.live ??
      (target && (role === 'master' || role === 'teaser')
        ? await singleRoleAsset(tx, model.id, item.id, role)
        : null)
    if (existing) {
      const written = await writeVersion(tx, model.id, draft, actor, { assetId: existing })
      await writeAliases(tx, model.id, draft, written.assetId, actor)
      if (bound !== null)
        await processedFrom(tx, model.id, item.id, bound, written.versionId, actor)
      created.push({ draftId: draft.id, ...written, membershipId: null, handle: role, media })
      continue
    }
    // A handle is never reused (schema §4): a removed `ed07` sends the file to the next number.
    const named = wanted.get(draft.id)
    const ordinal = !ORDINAL_ROLES.has(role)
      ? null
      : bound !== null && !sameFrame?.taken
        ? bound
        : named?.role === role && named.ordinal !== null
          ? named.ordinal
          : (ordinals.get(role) ?? 0) + 1
    if (ordinal !== null) ordinals.set(role, Math.max(ordinals.get(role) ?? 0, ordinal))
    const written = await writeVersion(tx, model.id, draft, actor, { itemId: item.id, media })
    if (bound !== null) await processedFrom(tx, model.id, item.id, bound, written.versionId, actor)
    const membershipId = await addMembership(
      tx,
      model.id,
      item,
      written.assetId,
      role,
      ordinal,
      position,
      actor,
    )
    position += 1
    await writeAliases(tx, model.id, draft, written.assetId, actor)
    created.push({
      draftId: draft.id,
      ...written,
      membershipId,
      handle: handleOf({ role, ordinal, variant_no: 0 }),
      media,
    })
  }

  if (!target) {
    const tags = await tagIds(tx, model, group.proposed_tags ?? [], actor)
    for (const tagId of tags.values()) {
      await tx.execute(sql`
        INSERT INTO item_tags (model_id, item_id, tag_id, source, added_by)
        VALUES (${model.id}::uuid, ${item.id}::uuid, ${tagId}::uuid,
                ${options.legacy ? 'import' : 'human'}, ${actor.id}::uuid)
        ON CONFLICT DO NOTHING`)
    }
    // Statuses of the fields move from the group to the object (schema §5).
    await tx.execute(sql`
      UPDATE annotation_fields SET group_id = NULL, item_id = ${item.id}::uuid
       WHERE model_id = ${model.id}::uuid AND group_id = ${group.id}::uuid`)
  } else {
    await touchItem(tx, model, target)
  }

  // A delivery of the order: the group's own order, or — for a new master version of a CUS
  // (the fix after a revision) — the open order the CUS was delivered for: «версии после
  // правок — к тому же заказу» (SPEC §4), a second delivery with `{master v2}` (schema §9.2).
  const orderId =
    item.type !== 'CUS'
      ? null
      : (group.custom_order_id ??
        (target && extend?.role === 'master_version'
          ? await openOrderOf(tx, model.id, item.id)
          : null))
  if (orderId) {
    const delivery = await recordDelivery(
      tx,
      model.id,
      orderId,
      group.id,
      item,
      created,
      drafts,
      actor,
    )
    await markDeliveredParts(tx, model, orderId, actor)
    // The revision is done with the basis «проверил(а)»: the person looked at the fix and took
    // it as one (DESIGN §2.5); the new version is its delivery.
    if (fix && delivery) {
      await completeRevision(
        tx,
        model,
        orderId,
        fix.revisionId,
        { basis: 'checked', delivery_id: delivery },
        actor,
      )
    }
  }

  // The hub's order of the group (package N): the CUS becomes its delivery, and the hub hears
  // of it through the outbox, as from «Привязать файл…» on the order's card.
  if (item.type === 'CUS' && group.hub_order_code) {
    await linkHubDelivery(
      tx,
      model,
      group.hub_order_code,
      { item_id: publicIdOf(item.type, item.number) },
      actor,
      `accept:${group.id}:${item.id}`,
    )
  }

  for (const { draft, of } of twins) {
    const file = created.find((one) => one.draftId === of.id) as CreatedFile
    await resolveAlias(
      tx,
      model.id,
      draft.id,
      { version_id: file.versionId, asset_id: file.assetId, item_id: item.id, type: item.type },
      draft.source_object_id,
      { decidedBy: actor.id },
    )
  }

  const outcome = target ? 'append' : 'new_item'
  for (const file of created) {
    await tx.execute(sql`
      UPDATE inbox_drafts
         SET state = 'resolved', outcome = ${outcome}, applied_item_id = ${item.id}::uuid,
             applied_version_id = ${file.versionId}::uuid, decided_at = now(),
             decided_by = ${actor.id}::uuid, updated_at = now(), row_version = row_version + 1
       WHERE model_id = ${model.id}::uuid AND id = ${file.draftId}::uuid`)
  }
  await tx.execute(sql`
    UPDATE inbox_groups SET closed_at = coalesce(closed_at, now()), updated_at = now(),
           row_version = row_version + 1
     WHERE model_id = ${model.id}::uuid AND id = ${group.id}::uuid`)

  // Claims of the old names on these files and their folders may become placements now
  // (SPEC §6.3): only those whose label the КМ confirmed for a page.
  await materializeClaims(tx, model.id, actor.id, {
    objectIds: drafts.flatMap((draft) => (draft.source_object_id ? [draft.source_object_id] : [])),
  })

  // Renditions built from each source are its master's (schema §3.3); already bound ones stay.
  for (const draft of files) {
    if (draft.source_hex && draft.master_hex) {
      await bindGenerations(
        tx,
        Buffer.from(draft.source_hex, 'hex'),
        Buffer.from(draft.master_hex, 'hex'),
      )
    }
  }

  // The same bytes waiting in other groups are aliases of these files from now on (§6.2).
  const accepted = files.flatMap((draft) => [draft.source_hex, draft.master_hex])
  const hexes = [...new Set(accepted.filter((hex): hex is string => Boolean(hex)))]
  const elsewhere = await aliasOpenDuplicates(tx, model.id, group.id, hexes)
  // Other bytes of the same picture waiting there ask ◆ «Похоже на ролик» from now on.
  await flagOpenCopies(tx, model.id, group.id, hexes)
  // A custom whose bytes already lie outside its section: «Копии кастомов» (§6.2).
  if (item.type === 'CUS') await raiseCustomCopies(tx, model.id, { items: [item.id] })
  // Files of the pack the catalog already had are links of the collection, not copies (SPEC
  // §7.1); the import of the old disk links its own after the accept.
  if (item.type === 'PRM' && channelId && !options.legacy) {
    await linkDuplicates(tx, model, group.id, channelId, item.id, null)
  }

  const publicId = publicIdOf(item.type, item.number)
  await logItemAction(tx, model, item, {
    action: how === 'upload' ? 'draft.accept_on_upload' : 'draft.accept',
    after: {
      Как: target ? `дополнение ${publicId}` : `новый объект ${publicId}`,
      Файлов: String(created.length),
      ...(twins.length + elsewhere > 0 ? { Дублей: String(twins.length + elsewhere) } : {}),
      ...(asIs > 0 ? { 'Как есть': `битый исходник: ${asIs}` } : {}),
      ...(packTaken ? { 'Номер из имени': `${packTaken} занят` } : {}),
      ...(how === 'upload' ? { Принято: 'при загрузке' } : {}),
    },
  })
  return {
    item_id: publicId,
    how,
    // The archive of orders is the owner's to change (access.ts): nobody else is offered to close.
    next_step: fix
      ? actor.role === 'owner'
        ? 'Закрыть заказ'
        : null
      : target
        ? null
        : nextStep(item.type),
  }
}

/** «Отклонить» (SPEC §6.1): the drafts are decided, their bytes stay (§9.1). */
export async function rejectGroup(
  tx: Tx,
  model: ModelScope,
  actor: Actor,
  groupId: string,
  reason: string | null,
): Promise<number> {
  await lockGroupForDecision(tx, model, groupId)
  const drafts = await lockOpenDrafts(tx, model, groupId)
  if (drafts.length === 0) throw new ApiProblem('case_resolved', 'Группа уже решена')
  await tx.execute(sql`
    UPDATE inbox_drafts
       SET state = 'resolved', outcome = 'rejected', reject_reason = ${reason || null},
           rejected_at = now(), decided_at = now(), decided_by = ${actor.id}::uuid,
           blocked_reason = NULL, updated_at = now(), row_version = row_version + 1
     WHERE model_id = ${model.id}::uuid AND id = ANY (${sql.param(drafts.map((draft) => draft.id))}::uuid[])`)
  await settleGroups(tx, model.id, [groupId])
  return drafts.length
}

/**
 * «Вернуть в работу» (schema §9.3): rejected drafts go back to `ready` while their bytes are
 * on disk — the trigger `inbox_draft_transition` checks it under the blob's row lock.
 */
export async function reopenGroup(tx: Tx, model: ModelScope, groupId: string): Promise<number> {
  await lockGroupForDecision(tx, model, groupId)
  const { rows } = await tx.execute<{ id: string }>(sql`
    UPDATE inbox_drafts
       SET state = 'ready', outcome = NULL, reopened_at = now(), reopen_count = reopen_count + 1,
           decided_at = NULL, decided_by = NULL, updated_at = now(), row_version = row_version + 1
     WHERE model_id = ${model.id}::uuid AND group_id = ${groupId}::uuid
       AND state = 'resolved' AND outcome = 'rejected'
    RETURNING id`)
  if (rows.length === 0) throw new ApiProblem('case_resolved', 'Возвращать нечего')
  await settleGroups(tx, model.id, [groupId])
  return rows.length
}
