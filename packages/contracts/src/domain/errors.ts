import { z } from 'zod'
import { GenderSchema } from './common'

/**
 * The fixed list of error codes (SPEC §11.2). Domain-rule codes go with 422;
 * the message never carries fan names, order texts or paths.
 */
export const ERROR_CODES = [
  'invalid_request',
  'unauthenticated',
  'forbidden',
  'not_found',
  'idempotency_conflict',
  'version_mismatch',
  'precondition_required',
  'rate_limited',
  'internal',
  /** The route is in the table, the server has no handler for it yet. */
  'not_implemented',
  'unavailable',
  /**
   * An action went to Hub and no answer came back (a network cut, Hub's 5xx, a timeout): it may or may not be done.
   * Never retried by itself: the screen says so and offers to re-read.
   */
  'outcome_unknown',
  'accept_blocked',
  'order_closed',
  'order_not_complete',
  /** «Новый заказ» on a card that already has an order: `details.order` is its address. */
  'order_exists',
  /** An agent changes a field a person edited last (SPEC §8.2): `details.fields`. */
  'edited_by_person',
  'row_marked',
  'row_not_marked',
  'row_cancelled',
  'second_person_onlyfans',
  'batch_rejected',
  'undo_expired',
  'case_resolved',
  'handoff_not_ready',
  /** A handoff was prepared again: the newer preparation replaced it. */
  'handoff_replaced',
  'number_not_issued',
  /**
   * `inbox.mark` without every file of the group, or a video without its look and sound:
   * `details.missing` — the file keys and what each lacks.
   */
  'markup_incomplete',
  /** Type change or removal while plan rows, placements, deliveries or promo point at it. */
  'item_in_use',
  /**
   * Hub does not publish this row (5б): a mass message, a surface of the other platform, an
   * OnlyFans file not in the page's vault, «Публикация» off, a row without time or, in an approval of
   * the week, with its time passed.
   */
  'publication_refused',
  /** Hub's blocking check stands: «Hub: вилка цен страницы не задана». */
  'publication_blocked',
  /** Hub has handed the publication to the platform: only the owner takes it off, in Hub. */
  'publication_handed',
] as const

export const ErrorCodeSchema = z.enum(ERROR_CODES)
export type ErrorCode = z.infer<typeof ErrorCodeSchema>

export const HTTP_STATUS_BY_CODE: Record<ErrorCode, number> = {
  invalid_request: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  idempotency_conflict: 409,
  version_mismatch: 412,
  precondition_required: 428,
  rate_limited: 429,
  internal: 500,
  not_implemented: 501,
  unavailable: 503,
  outcome_unknown: 502,
  accept_blocked: 422,
  order_closed: 422,
  order_not_complete: 422,
  order_exists: 422,
  edited_by_person: 422,
  row_marked: 422,
  row_not_marked: 422,
  row_cancelled: 422,
  second_person_onlyfans: 422,
  batch_rejected: 422,
  undo_expired: 422,
  case_resolved: 422,
  handoff_not_ready: 422,
  handoff_replaced: 422,
  number_not_issued: 422,
  markup_incomplete: 422,
  item_in_use: 422,
  publication_refused: 422,
  publication_blocked: 422,
  publication_handed: 422,
}

/** One format for every error. */
export const ApiErrorBodySchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
  request_id: z.string(),
})
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>

/** `details` of 412: who changed the record, to show «Диана изменила название 1 мин назад». */
export const ConflictDetailsSchema = z.object({
  changed_by: z.string(),
  /** Род для глагола: «Диана изменила», «Никита изменил»; нет — нейтрально. */
  changed_by_gender: GenderSchema.nullable().optional(),
  changed_at: z.string(),
  field: z.string().nullable(),
  current_version: z.int().positive(),
  current_value: z.unknown(),
})
export type ConflictDetails = z.infer<typeof ConflictDetailsSchema>
