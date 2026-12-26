import { expect, it } from 'vitest'
import { slotPassed } from './approval'

const NOW = '2026-12-27T09:00:00.000Z' // 12:00 in Moscow

it('a post whose time has passed is not for approval; one later the same day still is', () => {
  const at = (slot_date: string, slot_time: string | null, slot_at: string) => ({
    surface: 'wall' as const,
    slot_date,
    slot_time,
    slot_at,
  })
  expect(slotPassed(at('2026-12-26', '20:00', '2026-12-26T17:00:00.000Z'), NOW)).toBe(true)
  expect(slotPassed(at('2026-12-27', '12:00', NOW), NOW)).toBe(true)
  expect(slotPassed(at('2026-12-27', '20:00', '2026-12-27T17:00:00.000Z'), NOW)).toBe(false)
  // Without a time the day decides: today is still ahead.
  expect(slotPassed(at('2026-12-26', null, '2026-12-25T21:00:00.000Z'), NOW)).toBe(true)
  expect(slotPassed(at('2026-12-27', null, '2026-12-26T21:00:00.000Z'), NOW)).toBe(false)
  // An album of the vault goes late too.
  const album = at('2026-12-26', '20:00', '2026-12-26T17:00:00.000Z')
  expect(slotPassed({ ...album, surface: 'vault' }, NOW)).toBe(false)
})
