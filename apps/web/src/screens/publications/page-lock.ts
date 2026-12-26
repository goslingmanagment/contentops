import type { PublicationPage } from '@contentops/contracts'

/**
 * Pages whose own publishing is on and whose posts still do not go out: a platform's switch is off, or the key of
 * Hub's OnlyFans API does not let them through. One line a reason, with its pages. A page switched off or stopped
 * itself says so in its own chip.
 */
export function platformLocks(
  pages: readonly PublicationPage[],
): { words: string; pages: string[] }[] {
  const byWords = new Map<string, string[]>()
  for (const page of pages) {
    if (page.lock_words === null || !page.enabled || page.stopped) continue
    byWords.set(page.lock_words, [...(byWords.get(page.lock_words) ?? []), page.label])
  }
  return [...byWords].map(([words, labels]) => ({ words, pages: labels }))
}
