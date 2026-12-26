import { z } from 'zod'
import { AccountCodeSchema, InstantSchema, LocalDateSchema } from './common'

/**
 * «Публикации» (products plan §2.4, package C2): ContentOps' own screen over Agency Hub's publications. Hub is the
 * engine (the queue, the sends, the journal); ContentOps reads and acts AS THE SIGNED-IN PERSON through Hub's person's
 * door with the person's grant, so what a person sees and may do is Hub's answer alone: the owner every page, a content
 * manager the pages of her models. Nothing of it is stored here.
 */

/** Why the screen shows no Hub answer: `no_grant` — an own account of ContentOps (nobody in the people registry). */
export const PublicationsHubStateSchema = z.enum([
  'ok',
  'unreachable',
  'no_grant',
  'no_hub',
  'refused',
])
export type PublicationsHubState = z.infer<typeof PublicationsHubStateSchema>

/** The windows of the feed: what goes out, what went out. */
export const PublicationWindowSchema = z.enum(['next7', 'next30', 'last7', 'last30', 'all'])
export type PublicationWindow = z.infer<typeof PublicationWindowSchema>

/** One file of a post: its place, a preview or the post's own file, and the name to show. */
export const PublicationFileSchema = z.object({
  position: z.int().nonnegative(),
  role: z.enum(['media', 'preview']),
  source: z.enum(['vault', 'file']),
  name: z.string().nullable(),
})

/** One check of a post by Hub: what it found, how much it stops. */
export const PublicationFindingSchema = z.object({
  code: z.string(),
  severity: z.string(),
  /** Hub's words of it (one table, Hub's); null — an older Hub. */
  words: z.string().nullable(),
})

export const PublicationRowSchema = z.object({
  id: z.int().positive(),
  /** Hub's page label (`lora-1`) and the page here, when ContentOps knows it. */
  hub_page: z.string(),
  account: AccountCodeSchema.nullable(),
  platform: z.string(),
  kind: z.string(),
  status: z.string(),
  version: z.int().positive(),
  text: z.string(),
  publish_at: InstantSchema,
  expires_at: InstantSchema.nullable(),
  price_mills: z.int().nullable(),
  files: z.array(PublicationFileSchema),
  findings: z.array(PublicationFindingSchema),
  blocked: z.boolean(),
  /** Who made the draft: a person, an agent, Hub itself. */
  author: z.enum(['human', 'agent', 'hub']),
  platform_post_ref: z.string().nullable(),
  status_reason: z.string().nullable(),
  /** The reason in Hub's words (never the code); null — none, or an older Hub. */
  status_reason_words: z.string().nullable(),
  /** A vault album's reason part by part, with the files each names. */
  status_reason_parts: z
    .array(z.object({ text: z.string(), names: z.array(z.string()) }))
    .nullable(),
  /** A withdrawal or a deletion Hub sent, as its command stands (`confirmed`, `rejected`, …): codes, not for a person. */
  withdrawal: z.string().nullable(),
  deletion: z.string().nullable(),
  /** What happened to that command, in Hub's words, when the status does not say it. */
  command_note: z.string().nullable(),
  status_changed_at: InstantSchema,
  /** The plan's row this post was prepared from here («подготовлено и отправлено в Hub»). */
  plan_row: z.object({ id: z.string(), date: LocalDateSchema }).nullable(),
})
export type PublicationRow = z.infer<typeof PublicationRowSchema>

/** A post put in the platform's schedule by hand, as Hub last read it. */
export const ManualQueueEntrySchema = z.object({
  queue_id: z.string(),
  publish_at: InstantSchema.nullable(),
  text: z.string(),
  media_count: z.int().nullable(),
})

export const PublicationPageSchema = z.object({
  hub_page: z.string(),
  account: AccountCodeSchema.nullable(),
  label: z.string(),
  platform: z.string(),
  /** The page's publishing: on, off, or stopped by Hub itself (`autostop`). */
  enabled: z.boolean(),
  stopped: z.string().nullable(),
  /** Why Hub stopped it, in Hub's words. */
  stopped_words: z.string().nullable(),
  /**
   * What keeps the page's approved posts from going out now, in Hub's words: a switch (OnlyFans has its own), the
   * scope of Hub's OnlyFans API key, the page itself. Null — they go.
   */
  lock_words: z.string().nullable(),
  paid_price_min_mills: z.int().nullable(),
  paid_price_max_mills: z.int().nullable(),
  repost_threshold_days: z.int(),
  daily_limit: z.int().nullable(),
  /** The platform's schedule as Hub last read it; null — Hub does not read this page's schedule. */
  queue: z
    .object({
      read_at: InstantSchema.nullable(),
      complete: z.boolean(),
      stale: z.boolean(),
      refresh_requested_at: InstantSchema.nullable(),
      last_failure: z.string().nullable(),
      manual: z.array(ManualQueueEntrySchema),
    })
    .nullable(),
})
export type PublicationPage = z.infer<typeof PublicationPageSchema>

export const PublicationsFeedSchema = z.object({
  hub: PublicationsHubStateSchema,
  read_at: InstantSchema,
  /** Hub's global switch: off — nothing goes out on any page. */
  global_enabled: z.boolean().nullable(),
  pages: z.array(PublicationPageSchema),
  publications: z.array(PublicationRowSchema),
  /** The list stopped at its limit: narrow the filter. */
  capped: z.boolean(),
  /** The owner's: Hub's Fansly pages of this model that need a login («Нужен вход в Fansly»). */
  login_needed: z.array(z.string()),
})
export type PublicationsFeed = z.infer<typeof PublicationsFeedSchema>

export const PublicationsFeedQuerySchema = z.object({
  window: PublicationWindowSchema.default('next30'),
  /** Hub's status (`draft`, `unknown`…), or `not_out` — «Не вышли» (not published, rejected, missed). */
  status: z.string().max(40).optional(),
  page: z.string().max(100).optional(),
})

export const PublicationEventSchema = z.object({
  at: InstantSchema,
  from: z.string().nullable(),
  to: z.string(),
  actor: z.enum(['human', 'agent', 'hub']),
  /** Who, by name (a person's registry name, an agent's name): null — Hub did it, or did not say. */
  actor_name: z.string().nullable(),
  reason: z.string().nullable(),
  /** The reason in Hub's words. */
  reason_words: z.string().nullable(),
})

/** A vault album's run in Hub's words: progress, the file going up, files left out, the price and the day's ceiling. */
export const PublicationAlbumRunSchema = z.object({
  landed: z.string(),
  current: z.string().nullable(),
  missing: z.string().nullable(),
  stop: z.string().nullable(),
  price: z.string(),
  ceiling: z.string().nullable(),
  files: z.array(z.object({ name: z.string(), size: z.string(), state: z.string() })),
})
export type PublicationAlbumRun = z.infer<typeof PublicationAlbumRunSchema>

/**
 * Where a Fansly post goes, in names: its wall (none named — the page's default wall), the walls it is pinned on, its
 * subscription tiers. Never a price. Null on the card: not Fansly, or Hub did not say.
 */
export const PublicationTargetsSchema = z.object({
  wall: z.string().nullable(),
  pinned: z.string().nullable(),
  tiers: z.string().nullable(),
})
export type PublicationTargets = z.infer<typeof PublicationTargetsSchema>

export const PublicationCardSchema = z.object({
  hub: PublicationsHubStateSchema,
  publication: PublicationRowSchema.nullable(),
  events: z.array(PublicationEventSchema),
  approved_at: InstantSchema.nullable(),
  /** Who drafted it and who approved it, by name; null — Hub did not say (the card says the kind). */
  author_name: z.string().nullable(),
  approved_by_name: z.string().nullable(),
  targets: PublicationTargetsSchema.nullable(),
  album: PublicationAlbumRunSchema.nullable(),
})
export type PublicationCard = z.infer<typeof PublicationCardSchema>

/** What an action did: `done`, or `refused` by Hub with its words; `publication_id` — the post to open next. */
export const PublicationActionAnswerSchema = z.object({
  outcome: z.enum(['done', 'refused']),
  words: z.string().nullable(),
  publication_id: z.int().positive().nullable(),
})
export type PublicationActionAnswer = z.infer<typeof PublicationActionAnswerSchema>

export const PublicationApproveCommandSchema = z.object({ version: z.int().positive() })

/** «Утвердить выбранные»: the drafts with the versions the person saw, in the feed's order. */
export const PublicationApproveManyCommandSchema = z.object({
  items: z
    .array(z.object({ id: z.int().positive(), version: z.int().positive() }))
    .min(1)
    .max(200),
})
export type PublicationApproveManyCommand = z.infer<typeof PublicationApproveManyCommandSchema>

/** Each draft's outcome, a refusal in Hub's words. */
export const PublicationApproveManyAnswerSchema = z.object({
  results: z.array(
    z.object({
      id: z.int().positive(),
      outcome: z.enum(['approved', 'refused']),
      words: z.string().nullable(),
    }),
  ),
})
export type PublicationApproveManyAnswer = z.infer<typeof PublicationApproveManyAnswerSchema>

/** «Проверить»: it went out (the post's number on the platform and where it is; a vault album: neither), or it did not. */
export const PublicationResolveCommandSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('went_out'),
    /** Where the post is now: Hub needs it with the post's number, except for a vault album. */
    state: z.enum(['scheduled', 'published']).optional(),
    platform_post_ref: z
      .string()
      .regex(/^[0-9A-Za-z_-]{1,64}$/)
      .optional(),
  }),
  z.object({ outcome: z.literal('did_not_go_out') }),
])
export type PublicationResolveCommand = z.infer<typeof PublicationResolveCommandSchema>

/** A page's publishing, as the owner sets it (the paid price range in mills). */
export const PublicationPageSettingsCommandSchema = z.object({
  enabled: z.boolean(),
  paid_price_min_mills: z.int().nonnegative().nullable(),
  paid_price_max_mills: z.int().nonnegative().nullable(),
  repost_threshold_days: z.int().nonnegative(),
  daily_limit: z.int().positive().nullable(),
})
export type PublicationPageSettingsCommand = z.infer<typeof PublicationPageSettingsCommandSchema>

/** The switches and limits of publishing, as Hub holds them; `ofapi` — whether the OnlyFans API key is set. */
export const PublicationSwitchSchema = z.object({
  key: z.string(),
  value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
  version: z.int().nullable(),
})
export const PublicationSwitchesSchema = z.object({
  hub: PublicationsHubStateSchema,
  switches: z.array(PublicationSwitchSchema),
  ofapi: z.boolean().nullable(),
})
export type PublicationSwitches = z.infer<typeof PublicationSwitchesSchema>

export const PublicationSwitchSetCommandSchema = z.object({
  patches: z
    .array(
      z.object({
        key: z.string().max(80),
        value: z.union([z.string(), z.number(), z.boolean()]),
        expected_version: z.int().nonnegative().optional(),
      }),
    )
    .min(1)
    .max(8),
})
