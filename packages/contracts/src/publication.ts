import type { PlacementVerdict } from './domain/placement'
import type { PublicationCheck, PublicationKind, PublicationState } from './domain/plan'

/**
 * Words of a publication through Hub (SPEC §7 «Публикация через Hub», DESIGN §4.11, §5.2): the
 * state the row shows, Hub's checks and reasons in Russian, and the verdict of a row whose
 * publication has gone to Hub — the link row → publication → post is exact, so the waiting and
 * «не вышло» rules of matching do not apply to it.
 */

export const PUBLICATION_KIND_LABEL: Record<PublicationKind, string> = {
  fyp_post: 'пост в фуп',
  subscriber_post: 'пост на стену',
  paid_post: 'пост на стену с ценой',
  story: 'сториз',
  vault_album: 'альбом vault',
}

export const PUBLICATION_STATE_WORD: Record<PublicationState, string> = {
  draft: 'черновик в Hub',
  sent: 'отправлено',
  scheduled: 'в расписании',
  published: 'вышло',
  not_published: 'не вышло',
  unverified: 'не удалось проверить',
  cancelled: 'публикация отменена',
}

/**
 * Hub's checks of a draft (`findings[].code`) in words — the codes Hub's checks really give (Hub
 * `publication-words.ts`, its one table; audit 03.12.2026, W1-4). The row keeps the code without
 * Hub's details (the day, the count), so the words are general; «Публикации» shows Hub's own. An
 * unknown one keeps its code.
 */
const FINDING_TEXT: Record<string, string> = {
  publish_time_past: 'Hub: время выхода уже прошло — перенесите строку',
  publish_time_far_future: 'Hub: дата выхода больше чем через 90 дней — проверьте день и год',
  file_of_another_model: 'Hub: файл другой модели, не модели этой страницы',
  media_not_on_page: 'Hub: этого файла нет среди файлов страницы',
  repost_within_threshold: 'Hub: этот файл недавно выходил или уже стоит в другой публикации',
  posted_before: 'Hub: этот файл уже выходил на странице',
  price_range_not_set:
    'Hub: вилка цен страницы не задана — пост с ценой ждёт, пока её задаст владелец',
  price_out_of_range: 'Hub: цена вне вилки цен страницы',
  paid_post_off_on_onlyfans: 'Hub: платные посты на OnlyFans пока выключены',
  onlyfans_publishing_off: 'Hub: посты на OnlyFans сейчас не ставит — включает владелец',
  volume_high: 'Hub: в этот день постов больше, чем обычно',
  daily_limit_exceeded: 'Hub: в этот день постов больше предела страницы',
  wall_not_on_page: 'Hub: выбранной стены нет на странице',
  wall_default_unknown: 'Hub: стена не выбрана, а основную стену страницы Hub не знает',
  tier_not_on_page: 'Hub: выбранного уровня подписки нет на странице',
  onlyfans_file_too_large: 'Hub: файл больше, чем Hub загружает на OnlyFans',
  onlyfans_file_upload_unsupported: 'Hub: новый файл на OnlyFans сейчас не загрузить',
  fansly_file_upload_unsupported: 'Hub: новые файлы на Fansly Hub пока не загружает',
  fansly_several_tiers_unsupported:
    'Hub: пост для нескольких уровней подписки на Fansly Hub пока не ставит',
  platform_schedule_incomplete:
    'Hub: расписание площадки прочитано не целиком — повтор файла мог не попасть в проверку',
  file_deleted: 'Hub: файл удалён с сервера Hub — подготовьте заново',
}

export function findingText(code: string): string {
  return FINDING_TEXT[code] ?? `Hub: ${code.replaceAll('_', ' ')}`
}

export function publicationCheck(finding: { code: string; severity: string }): PublicationCheck {
  const severity =
    finding.severity === 'blocking' || finding.severity === 'warning' ? finding.severity : 'info'
  return { code: finding.code, severity, text: findingText(finding.code) }
}

/** Why it did not go out (`statusReason` of Hub), in words. */
const REASON_TEXT: Record<string, string> = {
  upload_failed: 'файл не загрузился',
  media_rejected: 'площадка не приняла файл',
  platform_rejected: 'площадка отклонила пост',
  missed: 'время выхода прошло, площадка не опубликовала',
  withdrawn: 'снята владельцем в Hub',
  rejected: 'отклонена в Hub',
  answer_lost: 'ответ площадки потерян',
  session_expired: 'вход в аккаунт площадки истёк',
}

export function publicationReasonText(status: string, reason: string | null): string {
  const key = reason ?? (status === 'not_published' ? null : status)
  if (key === null) return 'Hub не назвал причину'
  return REASON_TEXT[key] ?? key.replaceAll('_', ' ')
}

/** The verdict of a row whose publication went to Hub; `null` — the row's own verdict stands. */
export function publicationVerdict(
  base: PlacementVerdict,
  publication: { state: PublicationState; text: string; date: string | null },
): PlacementVerdict | null {
  const keep = { notes: base.notes, facts: { ...base.facts, hub: publication.text } }
  const date = publication.date ?? base.date
  switch (publication.state) {
    case 'sent':
      return {
        ...keep,
        level: 'scheduled',
        sign: null,
        word: PUBLICATION_STATE_WORD.sent,
        detail: null,
        reason: publication.text,
        date,
      }
    case 'scheduled':
      return {
        ...keep,
        level: 'scheduled',
        sign: null,
        word: PUBLICATION_STATE_WORD.scheduled,
        detail: null,
        reason: publication.text,
        date,
      }
    case 'published':
      return {
        ...keep,
        level: 'confirmed_exact',
        sign: 'done',
        word: PUBLICATION_STATE_WORD.published,
        detail: 'Hub',
        reason: publication.text,
        date,
      }
    case 'not_published':
      return {
        ...keep,
        level: 'not_published',
        sign: 'trouble',
        word: PUBLICATION_STATE_WORD.not_published,
        detail: publication.text.replace(/^Hub: /, ''),
        reason: publication.text,
        date,
      }
    case 'unverified':
      return {
        ...keep,
        level: 'cannot_verify',
        sign: null,
        word: PUBLICATION_STATE_WORD.unverified,
        detail: 'решает владелец в Hub',
        reason: publication.text,
        date,
      }
    default:
      return null
  }
}
