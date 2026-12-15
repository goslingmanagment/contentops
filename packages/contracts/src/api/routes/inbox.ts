import { z } from 'zod'
import {
  AcceptCommandSchema,
  DecideCommandSchema,
  GroupIdsCommandSchema,
  MarkGroupCommandSchema,
  MergeGroupsCommandSchema,
  RejectGroupCommandSchema,
  SetGroupsTypeCommandSchema,
  SplitGroupCommandSchema,
  UpdateDraftCommandSchema,
  UpdateDraftFilesCommandSchema,
} from '../../commands/inbox'
import {
  ResolveDisputeCommandSchema,
  SaveLabelsCommandSchema,
  UpdateLegacyInputsCommandSchema,
} from '../../commands/settings'
import { CreateUploadCommandSchema } from '../../commands/uploads'
import { InstantSchema } from '../../domain/common'
import {
  AcceptManyResultSchema,
  AcceptResultSchema,
  InboxAlertListSchema,
  InboxAlertSchema,
  InboxGroupSchema,
  InboxListSchema,
  UploadResultSchema,
} from '../../domain/inbox'
import { LegacyInputsSchema, LegacyReviewSchema } from '../../domain/legacy'
import { DownloadAnswerSchema, OperationAcceptedSchema } from '../../domain/operations'
import { BatchResultSchema, PageQuerySchema } from '../../domain/pagination'
import { defineRoute, QueryListSchema } from '../route'
import { FileBodySchema } from './media'

export const InboxQuerySchema = PageQuerySchema.extend({
  /** `active` — «Новое»; `accepted`, `rejected` — «Решённое». */
  state: z.enum(['active', 'accepted', 'rejected']).optional(),
  /**
   * `missing` — only groups of «Новое» without a current markup (never marked, or stale after a
   * new file, a split or a merge): what an agent marks next.
   */
  markup: z.enum(['missing']).optional(),
})

export const InboxAlertQuerySchema = PageQuerySchema.extend({
  /** `open` (default) — not dismissed yet; `all` — dismissed too. */
  state: z.enum(['open', 'all']).optional(),
  /** Seen at or after this instant: what came since the last look. */
  since: InstantSchema.optional(),
})

/** «Приехало»: groups, decisions, accepting, and «Разбор старого». */
export const inboxRoutes = {
  list: defineRoute({
    method: 'GET',
    path: '/api/v1/{model}/inbox',
    query: InboxQuerySchema,
    response: InboxListSchema,
  }),
  get: defineRoute({
    method: 'GET',
    path: '/api/v1/{model}/inbox/groups/{group}',
    response: InboxGroupSchema,
    versioned: true,
  }),
  update: defineRoute({
    method: 'PATCH',
    path: '/api/v1/{model}/inbox/groups/{group}',
    body: UpdateDraftCommandSchema,
    response: InboxGroupSchema,
    versioned: true,
  }),
  /** Roles and order of the files: the role chip menu and photos moved by drag. */
  files: defineRoute({
    method: 'PATCH',
    path: '/api/v1/{model}/inbox/groups/{group}/files',
    body: UpdateDraftFilesCommandSchema,
    response: InboxGroupSchema,
    versioned: true,
  }),
  /** «Скачать исходник»: one file at once, several files as a ZIP in the tray (202). */
  download: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups/{group}/downloads',
    response: DownloadAnswerSchema,
  }),
  /**
   * `download_url` of «Скачать исходник»: one file of the group (`file` = its key) or the ZIP
   * the operation built (`zip` = the operation); no receipt — a draft has no ID (schema §9.2).
   */
  source: defineRoute({
    method: 'GET',
    path: '/api/v1/{model}/inbox/groups/{group}/source',
    query: z.object({ file: z.string().optional(), zip: z.string().optional() }),
    response: FileBodySchema,
  }),
  /**
   * The agent's markup (SPEC §6.1, DESIGN §4.8): sure or a question, a reason, «не контент»,
   * what it checked, what it saw and heard in EVERY file of the group, and the chat it judged by;
   * `null` clears it. A markup that leaves out a file, or the sound of a video, is refused (422
   * `markup_incomplete`, `details.missing`). The fields themselves — with `update`. Only an open
   * group, by its version (`If-Match`); the owner, managers and their agents.
   */
  mark: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups/{group}:mark',
    body: MarkGroupCommandSchema,
    response: InboxGroupSchema,
    // Several agents may mark at once: a markup over a newer group is refused (412).
    versioned: true,
  }),
  decide: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups/{group}:decide',
    body: DecideCommandSchema,
    response: InboxGroupSchema,
  }),
  accept: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups/{group}:accept',
    body: AcceptCommandSchema,
    response: AcceptResultSchema,
  }),
  acceptMany: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups:accept',
    body: GroupIdsCommandSchema,
    response: AcceptManyResultSchema,
  }),
  setType: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups:set-type',
    body: SetGroupsTypeCommandSchema,
    response: BatchResultSchema,
  }),
  merge: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups:merge',
    body: MergeGroupsCommandSchema,
    response: InboxGroupSchema,
  }),
  split: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups/{group}:split',
    body: SplitGroupCommandSchema,
    response: InboxGroupSchema,
    success: 201,
  }),
  reject: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups/{group}:reject',
    body: RejectGroupCommandSchema,
    response: InboxGroupSchema,
  }),
  retry: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/groups/{group}:retry',
    response: InboxGroupSchema,
  }),
  restore: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/drafts/{group}:restore',
    response: InboxGroupSchema,
  }),
  /**
   * The last step of a web upload (DESIGN §3.7): with a target the files are accepted into
   * it by themselves and «принято при загрузке» goes to «Решённое»; «Другое» becomes a
   * group «Загружено вами» in «Приехало».
   */
  upload: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/uploads',
    body: CreateUploadCommandSchema,
    response: UploadResultSchema,
    success: 201,
  }),
  /**
   * «Копии кастомов» (SPEC §6.2): the bytes of a custom outside the customs section. Read by
   * everyone with the model, agents included (`contentops inbox alerts --model ari --json`).
   */
  alerts: defineRoute({
    method: 'GET',
    path: '/api/v1/{model}/inbox/alerts',
    query: InboxAlertQuerySchema,
    response: InboxAlertListSchema,
  }),
  /** «Понятно»: the owner has seen it; a person only — an agent never silences it (§11.1). */
  dismissAlert: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/inbox/alerts/{alert}:dismiss',
    response: InboxAlertSchema,
  }),
}

export const LegacyRunQuerySchema = z.object({
  /** Work id of a finished snapshot `scan:freeze:<date>`; the latest one when left out. */
  snapshot: z.string().optional(),
})

export const LegacyBytesQuerySchema = LegacyRunQuerySchema.extend({
  /** Top folders of the old disk, in the order of SPEC §6.3: `1. PPV`, `5. Sextings`; can repeat. */
  root: QueryListSchema,
  /** One folder inside them; the whole roots when left out. */
  folder: z.string().optional(),
  /** `true` — out of the order of the norm (one folder again, a test). */
  force: z.enum(['true', 'false']).optional(),
})

export const legacyRoutes = {
  get: defineRoute({ method: 'GET', path: '/api/v1/{model}/legacy', response: LegacyReviewSchema }),
  saveLabels: defineRoute({
    method: 'PUT',
    path: '/api/v1/{model}/legacy/labels',
    body: SaveLabelsCommandSchema,
    response: LegacyReviewSchema,
  }),
  resolve: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/legacy/disputes/{dispute}:resolve',
    body: ResolveDisputeCommandSchema,
    response: LegacyReviewSchema,
  }),
  /**
   * The metadata pass of stage 3 over a frozen snapshot (SPEC §6.3, work `import_parse`): claims,
   * number claims, review cases, then the reserve of numbers. The latest snapshot of the model
   * unless `snapshot` names one; a repeat with the same rules finds the same work.
   */
  parse: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/legacy:parse',
    query: LegacyRunQuerySchema,
    response: OperationAcceptedSchema,
    success: 202,
  }),
  /** The dry run `import plan` (PLAN этап 3): the same parse, only the report in the operation. */
  plan: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/legacy:plan',
    query: LegacyRunQuerySchema,
    response: OperationAcceptedSchema,
    success: 202,
  }),
  /**
   * The bytes of the old corpus, root by root (SPEC §6.3): groups and drafts of the snapshot's
   * revisions, their bytes from the local copy or the API, archives unpacked, groups without a
   * dispute accepted by themselves. A repeat accepts what became ready and changes nothing else.
   */
  bytes: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/legacy:bytes',
    query: LegacyBytesQuerySchema,
    response: OperationAcceptedSchema,
    success: 202,
  }),
  /** The reconciliation with the snapshot (SPEC §6.3 «Сверка»): the report in the operation. */
  reconcile: defineRoute({
    method: 'POST',
    path: '/api/v1/{model}/legacy:reconcile',
    query: LegacyRunQuerySchema,
    response: OperationAcceptedSchema,
    success: 202,
  }),
  /** The PPV registry export and the vault album titles the import reads (schema §9.7). */
  inputs: defineRoute({
    method: 'PUT',
    path: '/api/v1/{model}/legacy/inputs',
    body: UpdateLegacyInputsCommandSchema,
    response: LegacyInputsSchema,
  }),
}
