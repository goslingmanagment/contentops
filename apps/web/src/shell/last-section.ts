import { z } from 'zod'
import { readStored, writeStored } from '@/lib/browser-storage'

/**
 * Последняя модель и раздел в этой вкладке. При входе проверяем доступ заново (DESIGN §2.3).
 * Четыре раздела меню и два раздела «Только кастомы»; старое значение (`today`, `publications`,
 * `stats`) не разбирается — вход ведёт в Библиотеку.
 */
const LAST_SECTION_KEY = 'contentops:last-section'

export const SectionKeySchema = z.enum([
  'waiting',
  'shooting',
  'inbox',
  'library',
  'plan',
  'journal',
])
export type SectionKey = z.infer<typeof SectionKeySchema>

const LastSectionSchema = z.object({ model: z.string(), section: SectionKeySchema })
export type LastSection = z.infer<typeof LastSectionSchema>

export function readLastSection(): LastSection | null {
  const raw = readStored('session', LAST_SECTION_KEY)
  if (!raw) {
    return null
  }
  try {
    return LastSectionSchema.safeParse(JSON.parse(raw)).data ?? null
  } catch {
    return null
  }
}

export function rememberSection(value: LastSection): void {
  writeStored('session', LAST_SECTION_KEY, JSON.stringify(value))
}
