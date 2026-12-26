import type { PublicationPage } from '@contentops/contracts'
import { expect, it } from 'vitest'
import { platformLocks } from './page-lock'

const page = (label: string, over: Partial<PublicationPage> = {}): PublicationPage => ({
  hub_page: label,
  account: null,
  label,
  platform: 'onlyfans',
  enabled: true,
  stopped: null,
  stopped_words: null,
  lock_words: null,
  paid_price_min_mills: null,
  paid_price_max_mills: null,
  repost_threshold_days: 30,
  daily_limit: null,
  queue: null,
  ...over,
})

it('names the pages a platform lock holds, one line a reason; a page off by itself is left to its chip', () => {
  const off = 'публикация постов на OnlyFans выключена'
  expect(
    platformLocks([
      page('Free', { lock_words: off }),
      page('VIP', { lock_words: off }),
      page('Fansly 1', { platform: 'fansly' }),
      page('Fansly 2', { enabled: false, lock_words: 'публикация страницы выключена' }),
      page('Fansly 3', { stopped: 'fansly_http_401', lock_words: 'публикация страницы выключена' }),
    ]),
  ).toEqual([{ words: off, pages: ['Free', 'VIP'] }])
  expect(platformLocks([page('Free')])).toEqual([])
})
