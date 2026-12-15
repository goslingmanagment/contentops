import {
  DECISION_LABEL,
  type DraftErrorKind,
  type DraftHint,
  type DraftState,
  formatBytes,
  formatDuration,
  formatNumber,
  formatPercent,
  formatWhen,
  type InboxGroup,
  type Instant,
  type ItemType,
  type PreparingStage,
  type ReadyNote,
} from '@contentops/contracts'
import type { StatusKind } from '@contentops/ui/components/status-sign'

/** Слова «Приехало» (DESIGN §4.8, §5.3): тип, мета-строка, состояние, подсказки. */

/** Тип в строке группы: «Кастом · сегодня 11:02 · 1,9 ГБ». */
export const TYPE_WORD: Record<ItemType, string> = {
  ppv: 'PPV',
  fyp: 'FYP',
  custom: 'Кастом',
  set: 'Сет',
  sexting: 'Секстинг',
  life: 'Лайф',
  raw: 'Сырьё',
  promo: 'Промо',
}

/**
 * Размер группы: у архива, который ещё качается, файлов нет, и размер берётся из хода
 * скачивания («5,8 ГБ»); неизвестный или нулевой не пишется.
 */
function sizeOf(group: InboxGroup): number | null {
  if (group.size_bytes > 0) {
    return group.size_bytes
  }
  const total = group.state.kind === 'preparing' ? group.state.total_bytes : null
  return total !== null && total > 0 ? total : null
}

/** Куда «Положить»: «в Кастомы» — в кнопке панели и в ссылке раздела «Похоже на кастомы». */
export const DESTINATION: Record<ItemType, string> = {
  custom: 'в Кастомы',
  ppv: 'в PPV',
  set: 'в Сеты',
  sexting: 'в Секстинги',
  fyp: 'в FYP',
  life: 'в Лайф',
  raw: 'в Сырьё',
  promo: 'в Промо',
}

/**
 * Что в группе (DESIGN §4.8): «1 видео · 5:40», «8 видео и 28 фото», «22 фото». Архив, пока
 * качается, файлов не знает — тогда пусто.
 */
export function compositionLine(group: InboxGroup): string {
  const videos = videoCountOf(group)
  const photos = group.file_count - videos
  if (videos === 1 && photos === 0) {
    const duration = group.files.find((file) => file.media === 'video')?.duration_s
    return duration ? `1 видео · ${formatDuration(duration)}` : '1 видео'
  }
  return [
    videos > 0 ? `${formatNumber(videos)} видео` : null,
    photos > 0 ? `${formatNumber(photos)} фото` : null,
  ]
    .filter((part) => part !== null)
    .join(' и ')
}

function videoCountOf(group: InboxGroup): number {
  return group.video_count ?? group.files.filter((file) => file.media === 'video').length
}

/** Шапка панели: что в группе, когда приехала, сколько весит. */
export function metaLine(group: InboxGroup, now: Instant): string {
  const size = sizeOf(group)
  return [
    compositionLine(group) || null,
    formatWhen(group.arrived_at, now),
    size === null ? null : formatBytes(size),
  ]
    .filter((part) => part !== null)
    .join(' · ')
}

const GB = 1_000_000_000

/** «3,2 из 5,8 ГБ»: ход скачивания с одной цифрой после запятой, единица — один раз. */
export function bytesOf(done: number, total: number): string {
  if (total < GB) {
    return `${formatBytes(done)} из ${formatBytes(total)}`
  }
  const tenth = (bytes: number) => formatNumber(Math.floor((bytes / GB) * 10) / 10)
  return `${tenth(done)} из ${tenth(total)} ГБ`
}

type Preparing = Extract<DraftState, { kind: 'preparing' }>

const STAGE_TEXT: Record<PreparingStage, (state: Preparing) => string> = {
  discovered: (state) =>
    state.total_bytes === null ? 'качается' : `качается · ${formatBytes(state.total_bytes)}`,
  downloading: (state) =>
    state.done_bytes !== null && state.total_bytes !== null
      ? `качается ${bytesOf(state.done_bytes, state.total_bytes)}`
      : 'качается',
  preview: (state) => withShare('превью', state.progress),
  compressing: (state) => withShare('сжимается', state.progress),
  checking: () => 'проверяется',
}

function withShare(word: string, progress: number | null): string {
  return progress === null ? word : `${word} ${formatPercent(progress)}`
}

/** «Я.Диска», «Dropbox»: имя облака модели после «с» и «корень» (§1.1). */
export function sourceGenitive(source: string): string {
  return source === 'Я.Диск' ? 'Я.Диска' : source
}

/**
 * Короткое слово ▲ на плитке; в панели к нему добавляется подробность. Облако — то, что
 * сканируется у модели: «Пропал с Dropbox».
 */
function errorWord(error: DraftErrorKind, source: string): string {
  const words: Record<DraftErrorKind, string> = {
    master_failed: 'Мастер не собрался',
    source_broken: 'Исходник битый',
    fetch_failed: 'Не скачался',
    vanished: `Пропал с ${sourceGenitive(source)}`,
    archive_unreadable: 'Архив не читается',
    upload_failed: 'Загрузка не прошла проверку',
  }
  return words[error]
}

/**
 * ▲ в панели — со словами, что не так: «Мастер не собрался: рассинхрон звука». У пропавшей
 * пачки и нечитаемого архива путь и размер уже стоят в шапке панели.
 */
const ERROR_DETAILED: Record<DraftErrorKind, boolean> = {
  master_failed: true,
  source_broken: true,
  fetch_failed: true,
  vanished: false,
  archive_unreadable: false,
  upload_failed: true,
}

export function errorPhrase(error: DraftErrorKind, detail: string, source = 'Я.Диск'): string {
  const word = errorWord(error, source)
  return ERROR_DETAILED[error] && detail ? `${word}: ${detail}` : word
}

/**
 * Что сказать о готовой группе (§5.3). На плитке и в строке — коротко: там решает судьба
 * группы, и слово должно влезть целиком («исправление CUS-195»). Слова «готово» нет: файлы
 * ещё не в Библиотеке.
 */
function readyDetail(
  note: ReadyNote,
  channelName: (id: string) => string,
  detailed: boolean,
): string | null {
  switch (note.kind) {
    case 'extends':
      return `дополнит ${note.item_id}`
    case 'order_part':
      return note.proposed
        ? `похоже на заказ${/^K-\d+$/.test(note.order_id) ? ` ${note.order_id}` : ''}`
        : `часть заказа: ${note.part}`
    case 'fix_of':
      return `${detailed ? 'похоже на исправление' : 'исправление'} ${note.item_id}`
    case 'promo':
      return `Промо: ${channelName(note.channel)}`
    default:
      return null
  }
}

/** «FYP-0019» не рвётся на плитке на «FYP-» и «0019»: после дефиса ID — word joiner. */
function keepIds(text: string): string {
  return text.replace(/\b([A-Z]{2,4})-(?=\d)/g, '$1-\u2060')
}

export interface GroupStateView {
  sign: StatusKind | null
  text: string
  /** Ход «готовится», 0–100: тонкая полоска под словом. */
  progress: number | null
}

/**
 * Состояние на плитке и в строке: ◆ и ▲ со словом, остальное — серым. У готовой группы с
 * уточнением плитка показывает одно уточнение («дополнит SET-074»): «готово» уже сказал
 * заголовок раздела; панель (`detailed`) пишет полностью.
 */
export function groupStateView(
  group: InboxGroup,
  channelName: (id: string) => string,
  detailed = false,
  /** Облако модели: «Пропал с Dropbox». */
  source = 'Я.Диск',
): GroupStateView {
  const state = group.state
  switch (state.kind) {
    case 'preparing':
      return {
        sign: null,
        text: STAGE_TEXT[state.stage](state),
        progress: state.progress === null ? null : Math.round(state.progress * 100),
      }
    case 'ready': {
      // Разметка агента (SPEC §6.1): уверен — причина серым, не уверен — ◆ с вопросом.
      const markup = group.markup
      if (markup && !markup.sure && markup.question) {
        return { sign: 'turn', text: markup.question, progress: null }
      }
      const changed = group.hints.some((hint) => hint.kind === 'changed_after_snapshot')
      const head = markup
        ? markup.reason
        : (readyDetail(state.note, channelName, detailed) ?? fromWhere(group))
      const words = [head, changed ? 'изменён после снимка' : null]
      return { sign: null, text: words.filter(Boolean).join(' · '), progress: null }
    }
    case 'decision': {
      // ◆ «Похоже на ролик FYP-0019/master»: на плитке сразу видно, на что похоже.
      const like = state.decision === 'video_copy' ? findHint(group.hints, 'similar_video') : null
      return {
        sign: 'turn',
        text: like ? keepIds(like.text) : DECISION_LABEL[state.decision],
        progress: null,
      }
    }
    case 'error':
      return {
        sign: 'trouble',
        text: detailed
          ? errorPhrase(state.error, state.detail, source)
          : errorWord(state.error, source),
        progress: null,
      }
    case 'accepted':
      return { sign: 'done', text: `принято → ${state.item_id}`, progress: null }
    case 'rejected':
      return { sign: null, text: 'отклонено', progress: null }
  }
}

/** Откуда группа, когда больше сказать нечего: «из раздела 3. Customs», «загружено через браузер». */
function fromWhere(group: InboxGroup): string {
  return group.uploaded_by ? 'загружено через браузер' : `из раздела ${group.root}`
}

/** Подсказка одной строкой (вид «Список»): при нехватке места обрезается первой. */
export function hintText(hint: DraftHint): string {
  switch (hint.kind) {
    case 'row_change':
      return `было: ${hint.was} · стало: ${hint.now}`
    default:
      return hint.text
  }
}

/** Подсказка нужного вида с её полями. */
export function findHint<Kind extends DraftHint['kind']>(
  hints: readonly DraftHint[],
  kind: Kind,
): Extract<DraftHint, { kind: Kind }> | undefined {
  return hints.find((hint): hint is Extract<DraftHint, { kind: Kind }> => hint.kind === kind)
}
