import { z } from 'zod'
import { FanNameSchema, PpvKindSchema, RawPurposeSchema } from './catalog'
import {
  ActorRefSchema,
  InstantSchema,
  LocalDateSchema,
  MediaPreviewSchema,
  ModelCodeSchema,
  ProgressSchema,
  RecordVersionSchema,
  ThumbRefSchema,
} from './common'
import { FileRoleSchema, MasterFrameSchema, MediaKindSchema } from './files'
import { ItemIdSchema, type ItemType, ItemTypeSchema } from './item-type'

/** Stages of «готовится» (DESIGN §5.3). */
export const PreparingStageSchema = z.enum([
  'discovered',
  'downloading',
  'preview',
  'compressing',
  'checking',
])
export type PreparingStage = z.infer<typeof PreparingStageSchema>

/** ◆ «нужно решение». */
export const DecisionKindSchema = z.enum([
  'which_order',
  'video_in_set',
  'what_is_it',
  'number_taken',
  'cross_model',
  'substitute_montage',
  /** A readable archive with several shoots inside: accepted by its folders, not as one. */
  'split_archive',
  /** A processed frame whose download name is unknown: which frame of the set it is. */
  'which_frame',
  /** More clips than the type takes (a FYP is one clip): split the group by its clips. */
  'split_videos',
  /**
   * A video close to an accepted one by its print (SPEC §6.2): a copy of it — an alias, as an
   * exact duplicate — or a file of its own.
   */
  'video_copy',
])
export type DecisionKind = z.infer<typeof DecisionKindSchema>

export const DECISION_LABEL: Record<DecisionKind, string> = {
  which_order: 'Какой заказ?',
  video_in_set: 'Видео среди фото — куда?',
  what_is_it: 'Что это?',
  number_taken: 'Номер занят',
  cross_model: 'Такой файл есть у другой модели',
  substitute_montage: 'Подставить монтаж в строку?',
  split_archive: 'Разделить архив?',
  which_frame: 'К какому кадру?',
  split_videos: 'Несколько роликов — разделить?',
  video_copy: 'Похоже на ролик',
}

/** ▲ «ошибка». */
export const DraftErrorKindSchema = z.enum([
  'master_failed',
  /** ▲ «Исходник битый»: it opens and has a preview — «Принять как есть» (SPEC §9.2). */
  'source_broken',
  /** ▲ «Не скачался»: the source kept failing and the fetch gave up — «Повторить». */
  'fetch_failed',
  'vanished',
  'archive_unreadable',
  'upload_failed',
])
export type DraftErrorKind = z.infer<typeof DraftErrorKindSchema>

/** What «готово» adds after the word: «дополнит SET-074», «часть заказа: видео». */
export const ReadyNoteSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new') }),
  z.object({ kind: z.literal('extends'), item_id: ItemIdSchema }),
  z.object({
    kind: z.literal('order_part'),
    order_id: z.string(),
    part: z.string(),
    /**
     * The order was chosen by a rule on the evidence in the hints or by an agent (SPEC §8.2): a
     * person confirms it with «Да, это K-12» on this group, «Принять N» leaves it alone.
     */
    proposed: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('fix_of'), item_id: ItemIdSchema, revision_id: z.string() }),
  z.object({ kind: z.literal('promo'), channel: z.string() }),
])
export type ReadyNote = z.infer<typeof ReadyNoteSchema>

export const VideoInSetDestinationSchema = z.enum([
  'raw',
  'life',
  'fyp_source',
  'separate',
  'reject',
])
export type VideoInSetDestination = z.infer<typeof VideoInSetDestinationSchema>

export const AcceptHowSchema = z.enum(['new', 'extend', 'duplicate', 'upload', 'delivery', 'fix'])
export type AcceptHow = z.infer<typeof AcceptHowSchema>

export const DraftStateSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('preparing'),
    stage: PreparingStageSchema,
    progress: ProgressSchema.nullable(),
    done_bytes: z.int().nonnegative().nullable(),
    total_bytes: z.int().nonnegative().nullable(),
  }),
  z.object({ kind: z.literal('ready'), note: ReadyNoteSchema }),
  z.object({ kind: z.literal('decision'), decision: DecisionKindSchema }),
  z.object({ kind: z.literal('error'), error: DraftErrorKindSchema, detail: z.string() }),
  z.object({
    kind: z.literal('accepted'),
    item_id: ItemIdSchema,
    how: AcceptHowSchema,
    /** Exact duplicate: the file it matched, ✓ «уже есть: SET-069/ed07». */
    file_key: z.string().optional(),
    by: ActorRefSchema,
    at: InstantSchema,
  }),
  z.object({
    kind: z.literal('rejected'),
    reason: z.string().nullable(),
    by: ActorRefSchema,
    at: InstantSchema,
    days_left: z.int().nonnegative(),
  }),
])
export type DraftState = z.infer<typeof DraftStateSchema>

/** Fields of the draft as the decision panel edits them. */
export const DraftFieldsSchema = z.object({
  type: ItemTypeSchema.nullable(),
  title: z.string(),
  /** «Короткое английское название» (naming §4): optional, never blocks «Принять». */
  title_en: z.string().max(80),
  description: z.string(),
  tags: z.array(z.string()),
  ppv_kind: PpvKindSchema.nullable(),
  raw_purpose: RawPurposeSchema.nullable(),
  channel: z.string().nullable(),
  /** `new` or an existing collection `PRM-015`. */
  collection: z.string().nullable(),
  /** `null` — nobody answered: the object stays «не проверено» after «Принять» (SPEC §7). */
  second_person: z.boolean().nullable(),
  fan_name: FanNameSchema.nullable(),
  order_id: z.string().nullable(),
  shot_on: LocalDateSchema.nullable(),
})
export type DraftFields = z.infer<typeof DraftFieldsSchema>

export const DraftFileSchema = z.object({
  key: z.string(),
  file_name: z.string(),
  role: FileRoleSchema,
  /** «мастер», «тизер», «фото 3». */
  role_label: z.string(),
  media: MediaKindSchema,
  position: z.int().positive().nullable(),
  duration_s: z.number().nonnegative().nullable(),
  size_bytes: z.int().nonnegative(),
  thumb: ThumbRefSchema,
  /** What the viewer plays or shows, built from the source (SPEC §6.1); absent from the stub. */
  preview: MediaPreviewSchema.optional(),
  /**
   * Frames of a video from its first pass, up to ten at equal steps: «Сравнить» of «Похоже на
   * ролик» puts them next to the frames of the accepted file. Only the group itself sends them.
   */
  frames: z.array(MasterFrameSchema).optional(),
  shot_at: InstantSchema.nullable(),
})
export type DraftFile = z.infer<typeof DraftFileSchema>

export const DraftHintSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('similar'),
    text: z.string(),
    item_id: ItemIdSchema,
    file_key: z.string(),
  }),
  /**
   * «Похоже на ролик FYP-0019/master» (SPEC §6.2): the file `draft_key` of the group and the
   * accepted file `file_key` of `item_id` have close prints. ◆ while nobody answered it.
   */
  z.object({
    kind: z.literal('similar_video'),
    text: z.string(),
    item_id: ItemIdSchema,
    /** Handle of the accepted file: `master`, `raw03`. */
    file_key: z.string(),
    /** The file of this group the hint is about. */
    draft_key: z.string(),
    /** 0–100: the share of the 64 bits that match, the median frame. */
    similarity: z.int().min(0).max(100),
    frames_close: z.int().nonnegative(),
    frames: z.int().positive(),
    /** Durations of the pictures, this file and the accepted one. */
    duration_s: z.tuple([z.number().nonnegative(), z.number().nonnegative()]),
  }),
  z.object({ kind: z.literal('duration_mismatch'), text: z.string() }),
  z.object({ kind: z.literal('order_match'), text: z.string() }),
  z.object({ kind: z.literal('changed_after_snapshot'), text: z.string() }),
  /** The same file at another model; only someone with rights on both models receives it. */
  z.object({ kind: z.literal('other_model'), model: ModelCodeSchema, text: z.string() }),
  /** ◆ «Подставить монтаж в строку?»: the plan row as the upload saw it and as it is now. */
  z.object({ kind: z.literal('row_change'), was: z.string(), now: z.string() }),
  /**
   * ◆ «Что это?» on a folder of the old corpus without a number: why the import did not take it
   * by its section (SPEC §6.3) — «Только фото — это сет?», «Несколько съёмок: …».
   */
  z.object({ kind: z.literal('import_doubt'), text: z.string() }),
])
export type DraftHint = z.infer<typeof DraftHintSchema>

/** A candidate order for ◆ «Какой заказ?»: no preselection. */
export const OrderCandidateSchema = z.object({
  order_id: z.string(),
  title: z.string(),
  deadline: LocalDateSchema.nullable(),
  excerpt: z.string(),
  matched: z.array(z.string()),
})
export type OrderCandidate = z.infer<typeof OrderCandidateSchema>

/**
 * One thing the agent checked: ✓ when it holds, ◆ when a person should look at it. It may point
 * at a moment of a video of the group: «3:42» in the panel plays it from there.
 */
export const MarkupCheckSchema = z
  .object({
    ok: z.boolean(),
    text: z.string().trim().min(1).max(320),
    file_key: z.string().min(1).optional(),
    at_s: z.number().nonnegative().optional(),
  })
  .refine((check) => check.at_s === undefined || check.file_key !== undefined, {
    message: 'Момент — только с файлом',
    path: ['at_s'],
  })
export type MarkupCheck = z.infer<typeof MarkupCheckSchema>

/** A chat message the group was judged by; `action` — what someone did, not a quote. */
export const MarkupMessageSchema = z.object({
  author: z.string().trim().min(1).max(80),
  /** As the chat shows it: «10 дек, 20:56». */
  at: z.string().trim().max(40),
  text: z.string().trim().min(1).max(1000),
  /** «прислала видео»: shown grey, without quotes. */
  action: z.boolean().optional(),
})
export type MarkupMessage = z.infer<typeof MarkupMessageSchema>

/**
 * What the agent saw and heard in one file of the group: every file is described, so a group
 * is never judged by its first frames. A video needs both `look` (what happens, start to end)
 * and `sound` (speech and its language, a name said and when, music, noise or «звука нет»); a
 * photo may have `look` and has no sound.
 */
export const MarkupFileSchema = z.object({
  file_key: z.string().min(1),
  look: z.string().trim().max(2000).optional(),
  sound: z.string().trim().max(1000).optional(),
})
export type MarkupFile = z.infer<typeof MarkupFileSchema>

/** Files a markup may describe: a group of a few hundred photos still fits. */
export const MARKUP_FILES_MAX = 1000

/**
 * What an agent wrote about a group before a person looked (SPEC §6.1, DESIGN §4.8): it only
 * proposes, a person decides with one click. The type, title, description, tags and order are
 * the fields of the group (`inbox.update`), not repeated here. `inbox.mark` takes it without
 * `by` and `at`; the server sets them.
 */
export const MarkupBodySchema = z
  .object({
    /** Sure — the group sits under «Похоже на …»; not sure — under «Нужен ответ» with `question`. */
    sure: z.boolean(),
    /** «Это заказ K-12?»: required when not sure. */
    question: z.string().trim().min(1).max(160).nullable(),
    /** The line of the tile: «ответ на карточку заказа». */
    reason: z.string().trim().min(1).max(120),
    /** Not content (a screenshot, a test shot): «Похоже, не контент», «Убрать». */
    not_content: z.boolean(),
    checks: z.array(MarkupCheckSchema).max(8),
    context: z.array(MarkupMessageSchema).max(12),
    /** Every file of the group (the server refuses a markup that leaves one out). */
    files: z.array(MarkupFileSchema).max(MARKUP_FILES_MAX),
  })
  .refine((markup) => markup.sure || markup.question !== null, {
    message: 'Без уверенности нужен вопрос',
    path: ['question'],
  })
export type MarkupBody = z.infer<typeof MarkupBodySchema>

export const InboxMarkupSchema = MarkupBodySchema.and(
  z.object({ by: ActorRefSchema, at: InstantSchema }),
)
export type InboxMarkup = z.infer<typeof InboxMarkupSchema>

/** A group of «Приехало»: one pack from Я.Диск or one web upload. */
export const InboxGroupSchema = z.object({
  id: z.string(),
  /** As the model named it: «2:54 грудь попа». */
  title: z.string(),
  source_path: z.string(),
  root: z.string(),
  /** A web upload: who uploaded it through the browser; `null` for what came from Я.Диск. */
  uploaded_by: ActorRefSchema.nullable(),
  arrived_at: InstantSchema,
  size_bytes: z.int().nonnegative(),
  file_count: z.int().nonnegative(),
  /**
   * Videos of the whole group. The list sends only the first files of a group (`files` is shorter
   * than `file_count`); the group itself (`GET …/inbox/groups/{id}`) sends every file.
   */
  video_count: z.int().nonnegative().optional(),
  state: DraftStateSchema,
  /** One line under a disabled «Принять»: «Сначала выберите заказ». */
  accept_block: z.string().nullable(),
  fields: DraftFieldsSchema,
  hints: z.array(DraftHintSchema),
  files: z.array(DraftFileSchema),
  candidates: z.array(OrderCandidateSchema),
  /** Groups under the drafts of a readable archive, shown as a table of contents. */
  archive_entries: z.int().nonnegative().nullable(),
  /**
   * ◆ «К какому кадру?» (SPEC §6.1): the file being matched and the frames of the set,
   * similar by pHash first. Absent for every other state.
   */
  frame_choices: z
    .object({
      file_key: z.string(),
      frames: z.array(
        z.object({
          /** Handle of the source frame: `raw07`. */
          key: z.string(),
          label: z.string(),
          thumb: ThumbRefSchema,
          /** Close by pHash: shown first. */
          similar: z.boolean(),
        }),
      ),
    })
    .nullable()
    .optional(),
  /**
   * The object a web upload with a target was meant for, or the object the pack extends:
   * «Загрузить заново» after ▲ goes to the same object.
   */
  target_item: ItemIdSchema.nullable(),
  /**
   * The agent's markup (`inbox.mark`), only while it holds for the files of the group: a new
   * file, a split or a merge since makes it stale, and it is `null` until the agent marks again.
   */
  markup: InboxMarkupSchema.nullable().optional(),
  version: RecordVersionSchema,
})
export type InboxGroup = z.infer<typeof InboxGroupSchema>

export const InboxSectionSchema = z.enum(['decision', 'ready', 'preparing'])
export type InboxSection = z.infer<typeof InboxSectionSchema>

export function inboxSectionOf(state: DraftState): InboxSection | null {
  switch (state.kind) {
    case 'decision':
    case 'error':
      return 'decision'
    case 'ready':
      return 'ready'
    case 'preparing':
      return 'preparing'
    default:
      return null
  }
}

/**
 * Where a group sits in «Новое» (DESIGN §4.8): «Нужен ответ» — ◆, ▲ and a markup that is not
 * sure; «Похоже на …» — a ready group by its type, «Похоже, не контент» — marked so;
 * «Готовится». The server sorts by it, so a page never mixes the order of the sections.
 */
export const IntakePlaceSchema = z.union([
  z.literal('decision'),
  ItemTypeSchema,
  z.literal('not_content'),
  z.literal('preparing'),
])
export type IntakePlace = z.infer<typeof IntakePlaceSchema>

/** The order of the sections of «Новое». */
export const INTAKE_PLACES: readonly IntakePlace[] = [
  'decision',
  'custom',
  'ppv',
  'set',
  'sexting',
  'fyp',
  'life',
  'raw',
  'promo',
  'not_content',
  'preparing',
]

export function intakePlaceOf(group: {
  state: DraftState
  fields: { type: ItemType | null }
  markup?: { sure: boolean; not_content: boolean } | null | undefined
}): IntakePlace | null {
  const section = inboxSectionOf(group.state)
  if (section !== 'ready') return section
  const markup = group.markup
  if (markup && !markup.sure) return 'decision'
  if (markup?.not_content) return 'not_content'
  return group.fields.type ?? 'decision'
}

/** `GET /api/v1/<model>/inbox`, a page at a time (`cursor`, `limit`). */
export const InboxListSchema = z.object({
  items: z.array(InboxGroupSchema),
  next_cursor: z.string().nullable(),
  /** Decision plus ready: the same number on the tab and in the column. */
  count: z.int().nonnegative(),
  /** Groups of «Новое» by section, every page counted: the numbers of the section headers. */
  sections: z
    .object({
      decision: z.int().nonnegative(),
      ready: z.int().nonnegative(),
      preparing: z.int().nonnegative(),
      /** By place (`intakePlaceOf`): the numbers of «Нужен ответ» and «Похоже на …». */
      places: z.record(z.string(), z.int().nonnegative()).optional(),
    })
    .optional(),
  disk_checked_at: InstantSchema.nullable(),
  /** «Разбор старого · 38» is shown while this is above zero. */
  legacy_disputes: z.int().nonnegative(),
})
export type InboxList = z.infer<typeof InboxListSchema>

export const AcceptResultSchema = z.object({
  item_id: ItemIdSchema,
  how: AcceptHowSchema,
  /** Next step by type, for the action strip: «Отобрать кадры», «В план». */
  next_step: z.string().nullable(),
})
export type AcceptResult = z.infer<typeof AcceptResultSchema>

/** Answer to a finished web upload (`POST /api/v1/<model>/uploads`, DESIGN §3.7). */
export const UploadResultSchema = z.object({
  /** The group in «Приехало» («Загружено вами») or the accepted record in «Решённое». */
  group_id: z.string(),
  /** `inbox` — waits in «Приехало»; `attached` — accepted into the target by itself. */
  placed: z.enum(['inbox', 'attached']),
  /** The object the files joined; for a row waiting for a montage — the new object. */
  item_id: ItemIdSchema.nullable(),
  /** ◆ of a group in «Приехало»: «Что это?» when the type was not chosen. */
  decision: DecisionKindSchema.nullable(),
})
export type UploadResult = z.infer<typeof UploadResultSchema>
/**
 * `POST /api/v1/<model>/inbox/groups:accept`: per group, like every batch, plus what an
 * accepted group became — the strip names each one: «Принято: SET-075, + в SET-074».
 */
export const AcceptManyResultSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      ok: z.boolean(),
      code: z.string().nullable(),
      accepted: AcceptResultSchema.nullable(),
    }),
  ),
})
export type AcceptManyResult = z.infer<typeof AcceptManyResultSchema>

/**
 * «Копии кастомов» (SPEC §6.2, DESIGN §4.8): the bytes of a custom seen at a path outside the
 * customs section of the model — a copy or a moved file. One per custom and path; open until
 * the owner says «Понятно».
 */
export const InboxAlertSchema = z.object({
  id: z.string(),
  kind: z.literal('custom_copy'),
  state: z.enum(['open', 'dismissed']),
  /** The custom whose bytes lie elsewhere. */
  custom: z.object({ id: ItemIdSchema, title: z.string().nullable() }),
  /** Where the copy lies: the path from the model's folder, as the source names it. */
  path: z.string(),
  source: z.enum(['yandex_disk', 'dropbox']),
  /** Other live objects over the same bytes: what the copy became in the catalog. */
  also_in: z.array(ItemIdSchema),
  seen_at: InstantSchema,
  dismissed: z.object({ at: InstantSchema, by: ActorRefSchema }).nullable(),
})
export type InboxAlert = z.infer<typeof InboxAlertSchema>

/** `GET /api/v1/<model>/inbox/alerts`, newest first, a page at a time. */
export const InboxAlertListSchema = z.object({
  items: z.array(InboxAlertSchema),
  next_cursor: z.string().nullable(),
  /** Open alerts of the model, whatever the filter: «Копии кастомов · 2». */
  open: z.int().nonnegative(),
})
export type InboxAlertList = z.infer<typeof InboxAlertListSchema>

/**
 * A group the batch leaves alone: «похоже на исправление» becomes a new master version and
 * closes the revision, so someone has to look at it and accept it on its own (DESIGN §4.8).
 */
export function needsOwnAccept(group: InboxGroup): boolean {
  if (group.state.kind !== 'ready') return false
  const note = group.state.note
  return note.kind === 'fix_of' || (note.kind === 'order_part' && note.proposed === true)
}
