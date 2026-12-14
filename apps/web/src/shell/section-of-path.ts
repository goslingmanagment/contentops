import type { SectionKey } from './last-section'

/**
 * Раздел колонки по адресу: объект и его файлы — часть Библиотеки, остальное — по
 * второму сегменту (`/lora/plan/…` → План). Экраны вне меню (DESIGN §2.4а) подсвечивают
 * раздел, откуда в них ведёт нить: «Публикации» — План, «Статистика» — Библиотеку;
 * «Сегодня» — ничего. Поиск и настройки к разделам не относятся.
 */
const SECTION_BY_SEGMENT: Readonly<Record<string, SectionKey>> = {
  waiting: 'waiting',
  shooting: 'shooting',
  library: 'library',
  i: 'library',
  a: 'library',
  stats: 'library',
  inbox: 'inbox',
  plan: 'plan',
  publications: 'plan',
  journal: 'journal',
}

export function sectionOfPath(pathname: string): SectionKey | null {
  const segment = pathname.split('/')[2]
  return segment === undefined ? null : (SECTION_BY_SEGMENT[segment] ?? null)
}
