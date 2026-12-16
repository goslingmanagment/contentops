import { InfiniteQueryObserver, keepPreviousData, QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { buildJournalRows, hasJournalMore } from './journal-rows'

describe('hasJournalMore', () => {
  it('показывает строку подгрузки только для доступного курсора текущего фильтра', () => {
    const ready = { hasNextPage: true, isError: false, isPlaceholderData: false }
    expect(hasJournalMore(ready)).toBe(true)
    expect(hasJournalMore({ ...ready, hasNextPage: false })).toBe(false)
    expect(hasJournalMore({ ...ready, isError: true })).toBe(false)
    expect(hasJournalMore({ ...ready, isPlaceholderData: true })).toBe(false)
  })

  it.each([0, 1])('после ошибки второй страницы ждёт ручного повтора (retry=%i)', async (retry) => {
    const client = new QueryClient()
    const calls: (string | null)[] = []
    let fail = true
    const observer = new InfiniteQueryObserver(client, {
      queryKey: ['journal'],
      retry,
      retryDelay: 0,
      initialPageParam: null as string | null,
      queryFn: async ({ pageParam }) => {
        calls.push(pageParam)
        if (pageParam && fail) throw new Error('unavailable')
        return { next_cursor: pageParam ? null : 'second' }
      },
      getNextPageParam: (page) => page.next_cursor,
    })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await observer.refetch()
      expect(hasJournalMore(observer.getCurrentResult())).toBe(true)
      const failed = await observer.fetchNextPage()
      expect(failed).toMatchObject({ isError: true, hasNextPage: true, isFetchingNextPage: false })
      expect(failed.data?.pages).toHaveLength(1)
      expect(hasJournalMore(failed)).toBe(false)
      expect(buildJournalRows([], new Set(), hasJournalMore(failed))).toEqual([])
      expect(calls).toEqual(retry ? [null, 'second', 'second'] : [null, 'second'])

      fail = false
      const retrying = observer.refetch()
      expect(hasJournalMore(observer.getCurrentResult())).toBe(false)
      await retrying
      expect(hasJournalMore(observer.getCurrentResult())).toBe(true)
      const last = await observer.fetchNextPage()
      expect(last.data?.pages).toHaveLength(2)
      expect(hasJournalMore(last)).toBe(false)
    } finally {
      unsubscribe()
      client.clear()
    }
  })

  it('не подгружает страницу прежнего фильтра при keepPreviousData', async () => {
    const client = new QueryClient()
    const options = {
      queryKey: ['journal', 'all'],
      initialPageParam: null as string | null,
      queryFn: async () => ({ next_cursor: 'second' }),
      getNextPageParam: (page: { next_cursor: string }) => page.next_cursor,
      placeholderData: keepPreviousData,
    }
    const observer = new InfiniteQueryObserver(client, options)
    const unsubscribe = observer.subscribe(() => {})
    try {
      await observer.refetch()
      const previous = observer.getCurrentResult()
      expect(hasJournalMore(previous)).toBe(true)
      observer.setOptions({ ...options, queryKey: ['journal', 'filtered'] })
      const pending = observer.getCurrentResult()
      expect(pending.isPlaceholderData).toBe(true)
      expect(pending.data).toBe(previous.data)
      expect(hasJournalMore(pending)).toBe(false)
      await observer.refetch()
      expect(hasJournalMore(observer.getCurrentResult())).toBe(true)
    } finally {
      unsubscribe()
      client.clear()
    }
  })
})
