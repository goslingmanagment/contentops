import type { UpdateDraftCommand } from '@contentops/contracts/commands/inbox'
import { logAction, type Tx } from '@contentops/db'
import { sql } from 'drizzle-orm'
import { findItem } from '../catalog/ids'
import { checkVersion, isUuid } from '../commands'
import type { Actor, ModelScope, RequestContext } from '../context'
import { ApiProblem } from '../errors'
import type { HandlerRegistry } from '../handlers'
import { freshHubOrder } from '../hub-orders/fresh'
import { lockOpenDrafts, rejectGroup, reopenGroup } from '../intake/accept'
import {
  answerType,
  chooseOrder,
  decide,
  HUB_CODE,
  mergeGroups,
  retryGroup,
  splitGroup,
  updateFiles,
} from '../intake/decisions'
import { draftSource, planDraftDownload } from '../intake/draft-files'
import { ITEM_TO_DB_TYPE, inboxGroup, inboxList } from '../intake/inbox-view'
import { suggestOrders } from '../intake/order-suggest'
import { dropStagedOfGroup } from '../intake/staging'
import { createUpload } from '../intake/upload'
import { acceptAnswered, acceptKeepingLegacyNumber } from '../legacy/auto-accept'
import { findChannel } from '../promo/views'
import type { Services } from '../services'

/** «Приехало» (DESIGN §4.8–4.10): reading groups and editing the fields of a future object. */

function modelOf(ctx: RequestContext): ModelScope {
  if (!ctx.model) throw new ApiProblem('not_found', 'Такой модели нет')
  return ctx.model
}

function groupId(value: string): string {
  if (!isUuid(value)) throw new ApiProblem('not_found', 'Такой группы нет')
  return value
}

interface LockedGroup {
  id: string
  row_version: string
  title: string | null
}

export async function lockGroup(tx: Tx, modelId: string, id: string): Promise<LockedGroup> {
  const { rows } = await tx.execute<LockedGroup & Record<string, unknown>>(sql`
    SELECT id, row_version, coalesce(proposed_title, group_key) AS title FROM inbox_groups
     WHERE model_id = ${modelId}::uuid AND id = ${id}::uuid FOR UPDATE`)
  const [row] = rows
  if (!row) throw new ApiProblem('not_found', 'Такой группы нет')
  return row
}

/** The fields of the decision panel into the columns of the group (schema §3.4). */
async function writeFields(
  tx: Tx,
  model: ModelScope,
  actor: Actor,
  id: string,
  body: UpdateDraftCommand,
) {
  const sets = []
  if (body.type !== undefined) {
    sets.push(sql`proposed_type = ${body.type ? ITEM_TO_DB_TYPE[body.type] : null}`)
  }
  if (body.title !== undefined) sets.push(sql`proposed_title = ${body.title.trim() || null}`)
  // «Короткое английское название» (naming §4) goes to `title_en` of the object at «Принять».
  if (body.title_en !== undefined) {
    sets.push(sql`proposed_title_en = ${body.title_en.trim() || null}`)
  }
  if (body.description !== undefined) {
    sets.push(sql`proposed_description = ${body.description.trim() || null}`)
  }
  if (body.tags !== undefined) sets.push(sql`proposed_tags = ${JSON.stringify(body.tags)}::jsonb`)
  if (body.ppv_kind !== undefined) sets.push(sql`proposed_ppv_kind = ${body.ppv_kind}`)
  if (body.raw_purpose !== undefined) {
    const purpose = body.raw_purpose === 'mailing' ? 'mass_dm' : body.raw_purpose
    sets.push(sql`proposed_purpose = ${purpose}`)
  }
  if (body.second_person !== undefined) sets.push(sql`has_second_person = ${body.second_person}`)
  // «Канал ▾» and «Подборка: новая / PRM-015 ▾» of a promo pack (DESIGN §4.8). Another channel
  // drops a collection of the former one; a collection brings its channel.
  if (body.channel !== undefined) {
    const channel = body.channel === null ? null : (await findChannel(tx, model, body.channel)).id
    sets.push(sql`proposed_channel_id = ${channel}::uuid`)
    if (body.collection === undefined) {
      sets.push(sql`proposed_collection_id = CASE
        WHEN (SELECT promo_channel_id FROM content_items
               WHERE model_id = ${model.id}::uuid AND id = proposed_collection_id)
             IS NOT DISTINCT FROM ${channel}::uuid THEN proposed_collection_id END`)
    }
  }
  if (body.collection !== undefined) {
    const collection =
      body.collection === null || body.collection === 'new'
        ? null
        : await findItem(tx, model, body.collection)
    if (collection && collection.type !== 'PRM') {
      throw new ApiProblem('invalid_request', 'Это не подборка Промо', {
        collection: body.collection,
      })
    }
    sets.push(sql`proposed_collection_id = ${collection?.id ?? null}::uuid`)
    if (collection?.promo_channel_id && body.channel === undefined) {
      sets.push(sql`proposed_channel_id = ${collection.promo_channel_id}::uuid`)
    }
  }
  // «Заказ» of a custom: the KM's own upload becomes a delivery of the order (DESIGN §6.6).
  if (body.order_id !== undefined) {
    const drafts = await lockOpenDrafts(tx, model, id)
    await chooseOrder(
      tx,
      model,
      actor,
      id,
      body.order_id,
      drafts.map((draft) => draft.id),
    )
  }
  if (sets.length === 0 && body.order_id === undefined) return
  await tx.execute(sql`
    UPDATE inbox_groups
       SET ${sql.join([...sets, sql`updated_at = now()`, sql`row_version = row_version + 1`], sql`, `)}
     WHERE model_id = ${model.id}::uuid AND id = ${id}::uuid`)
}

export function inboxHandlers(services: Services): HandlerRegistry {
  const { db, command } = services
  /** A hub order chosen for a custom, recorded after the last read: asked of Hub by its code. */
  const freshOrder = async (ctx: RequestContext, address: string | null | undefined) => {
    if (address && HUB_CODE.test(address)) {
      await freshHubOrder(db, services.hubOrdersClient, modelOf(ctx), address)
    }
  }
  return {
    inbox: {
      list: ({ query, ctx }) =>
        inboxList(db, modelOf(ctx), query.state ?? 'active', {
          cursor: query.cursor,
          limit: query.limit,
        }),

      get: ({ params, ctx }) => inboxGroup(db, modelOf(ctx), groupId(params.group)),

      update: async ({ params, body, ctx }) => {
        await freshOrder(ctx, body.order_id)
        return command({ ctx, body }, async (tx, actor) => {
          const model = modelOf(ctx)
          const id = groupId(params.group)
          const group = await lockGroup(tx, model.id, id)
          await checkVersion(
            tx,
            ctx,
            {
              version: Number(group.row_version),
              subjectKind: 'inbox_groups',
              subjectId: id,
              field: 'fields',
            },
            () => null,
          )
          await writeFields(tx, model, actor, id, body)
          await logAction(tx, {
            modelId: model.id,
            subjectKind: 'inbox_groups',
            subjectId: id,
            subjectLabel: group.title ?? id,
            after: body,
          })
          if (body.type) await answerType(tx, model.id, [id])
          // A group that became a custom asks which order it is (SPEC §8.2).
          if (body.type === 'custom') await suggestOrders(tx, model.id, [id])
          if (body.type !== undefined || body.order_id !== undefined) {
            await acceptAnswered(tx, model, actor, [id])
          }
          return inboxGroup(tx, model, id)
        })
      },

      files: ({ params, body, ctx }) =>
        command({ ctx, body }, async (tx) => {
          const model = modelOf(ctx)
          const id = groupId(params.group)
          const group = await lockGroup(tx, model.id, id)
          await checkVersion(
            tx,
            ctx,
            {
              version: Number(group.row_version),
              subjectKind: 'inbox_groups',
              subjectId: id,
              field: 'files',
            },
            () => null,
          )
          await updateFiles(tx, model, id, body)
          return inboxGroup(tx, model, id)
        }),

      accept: async ({ params, body, ctx }) => {
        const model = modelOf(ctx)
        const id = groupId(params.group)
        const result = await command({ ctx, body }, (tx, actor) =>
          acceptKeepingLegacyNumber(tx, model, actor, id, body),
        )
        await dropStagedOfGroup(services, model.id, id)
        return result
      },

      acceptMany: async ({ body, ctx }) => {
        const model = modelOf(ctx)
        const results = await command({ ctx, body }, async (tx, actor) => {
          const out = []
          for (const raw of body.group_ids) {
            if (!isUuid(raw)) {
              out.push({ id: raw, ok: false, code: 'not_found', accepted: null })
              continue
            }
            try {
              // Each group in its own savepoint: one refusal does not undo the others.
              const accepted = await tx.transaction((inner) =>
                acceptKeepingLegacyNumber(inner, model, actor, raw, { as: 'default' }),
              )
              out.push({ id: raw, ok: true, code: null, accepted })
            } catch (error) {
              if (!(error instanceof ApiProblem)) throw error
              const reason = (error.details?.reason as string | undefined) ?? error.code
              out.push({ id: raw, ok: false, code: reason, accepted: null })
            }
          }
          return { results: out }
        })
        for (const row of results.results) {
          if (row.ok) await dropStagedOfGroup(services, model.id, row.id)
        }
        return results
      },

      reject: ({ params, body, ctx }) =>
        command({ ctx, body }, async (tx, actor) => {
          const model = modelOf(ctx)
          const id = groupId(params.group)
          const count = await rejectGroup(tx, model, actor, id, body.reason)
          await logAction(tx, {
            modelId: model.id,
            subjectKind: 'inbox_groups',
            subjectId: id,
            subjectLabel: 'Отклонено',
            after: { Файлов: String(count), Причина: body.reason ?? '—' },
          })
          return inboxGroup(tx, model, id)
        }),

      restore: ({ params, ctx }) =>
        command({ ctx, body: null }, async (tx) => {
          const model = modelOf(ctx)
          const id = groupId(params.group)
          const count = await reopenGroup(tx, model, id)
          await logAction(tx, {
            modelId: model.id,
            subjectKind: 'inbox_groups',
            subjectId: id,
            subjectLabel: 'Возвращено в работу',
            after: { Файлов: String(count) },
          })
          return inboxGroup(tx, model, id)
        }),

      merge: ({ body, ctx }) =>
        command({ ctx, body }, async (tx, actor) => {
          const model = modelOf(ctx)
          const into = await mergeGroups(tx, model, body.group_ids)
          await logAction(tx, {
            modelId: model.id,
            subjectKind: 'inbox_groups',
            subjectId: into,
            subjectLabel: 'Слито',
            after: { Групп: String(body.group_ids.length) },
          })
          await acceptAnswered(tx, model, actor, [into])
          return inboxGroup(tx, model, into)
        }),

      split: ({ params, body, ctx }) =>
        command({ ctx, body }, async (tx, actor) => {
          const model = modelOf(ctx)
          const id = groupId(params.group)
          const created = await splitGroup(tx, model, id, body.file_keys)
          await logAction(tx, {
            modelId: model.id,
            subjectKind: 'inbox_groups',
            subjectId: created,
            subjectLabel: 'Разделено',
            after: { Файлов: String(body.file_keys.length) },
          })
          await acceptAnswered(tx, model, actor, [id])
          return inboxGroup(tx, model, created)
        }),

      decide: async ({ params, body, ctx }) => {
        if (body.decision === 'which_order') await freshOrder(ctx, body.order_id)
        return command({ ctx, body }, async (tx, actor) => {
          const model = modelOf(ctx)
          const id = groupId(params.group)
          await decide(tx, model, actor, id, body)
          await logAction(tx, {
            modelId: model.id,
            subjectKind: 'inbox_groups',
            subjectId: id,
            subjectLabel: 'Решение',
            after: body,
          })
          await acceptAnswered(tx, model, actor, [id])
          return inboxGroup(tx, model, id)
        })
      },

      download: ({ params, ctx }) =>
        command({ ctx, body: null }, async (tx) => {
          const model = modelOf(ctx)
          const id = groupId(params.group)
          const group = await lockGroup(tx, model.id, id)
          const view = await inboxGroup(tx, model, id)
          const plan = await planDraftDownload(tx, services.store, model, id, view.title)
          // No receipt for a draft (schema §9.2): who downloaded what and when is the journal.
          await logAction(tx, {
            modelId: model.id,
            subjectKind: 'inbox_groups',
            subjectId: id,
            subjectLabel: group.title ?? view.title,
            after: { Скачано: plan.files.map((file) => file.name).join(', ') },
          })
          if (plan.answer.kind === 'ready') return plan.answer
          return {
            kind: 'operation' as const,
            operation_id: plan.answer.workId,
            status_url: `/api/v1/${model.code}/operations/${plan.answer.workId}`,
          }
        }),

      source: ({ params, query, ctx }) => {
        const model = modelOf(ctx)
        if (query.zip !== undefined && !isUuid(query.zip)) {
          throw new ApiProblem('not_found', 'Такого архива нет')
        }
        return draftSource(db, services.store, model, groupId(params.group), query)
      },

      retry: ({ params, ctx }) =>
        command({ ctx, body: null }, async (tx) => {
          const model = modelOf(ctx)
          const id = groupId(params.group)
          await retryGroup(tx, model, id)
          return inboxGroup(tx, model, id)
        }),

      setType: ({ body, ctx }) =>
        command({ ctx, body }, async (tx, actor) => {
          const model = modelOf(ctx)
          const results = []
          for (const raw of body.group_ids) {
            if (!isUuid(raw)) {
              results.push({ id: raw, ok: false, code: 'not_found' })
              continue
            }
            const { rowCount } = await tx.execute(sql`
              UPDATE inbox_groups
                 SET proposed_type = ${ITEM_TO_DB_TYPE[body.type]}, updated_at = now(),
                     row_version = row_version + 1
               WHERE model_id = ${model.id}::uuid AND id = ${raw}::uuid`)
            results.push({ id: raw, ok: (rowCount ?? 0) > 0, code: rowCount ? null : 'not_found' })
          }
          await logAction(tx, {
            modelId: model.id,
            subjectKind: 'inbox_groups',
            subjectLabel: `${results.filter((result) => result.ok).length} групп`,
            after: { type: body.type },
          })
          const typed = results.filter((result) => result.ok).map((result) => result.id)
          await answerType(tx, model.id, typed)
          if (body.type === 'custom') await suggestOrders(tx, model.id, typed)
          await acceptAnswered(tx, model, actor, typed)
          return { results }
        }),

      upload: ({ body, ctx }) => createUpload(services, ctx, body),
    },
  }
}
