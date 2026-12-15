import type { InboxGroup } from '@contentops/contracts'
import { useCallback, useState } from 'react'
import { useSession } from '@/data/session'
import { readStored, writeStored } from '@/lib/browser-storage'

/**
 * Какие видео группы человек открыл и включил (DESIGN §4.8): без этого «Положить» у группы с
 * видео закрыто. Помнится в браузере у каждого человека и группы, переживает перезагрузку.
 * Досмотрено ли до конца, не проверяется.
 */

function storageKey(person: string, group: string): string {
  return `inbox:played:${person}:${group}`
}

export function readPlayed(person: string | undefined, group: string): Set<string> {
  if (!person) {
    return new Set()
  }
  try {
    const value: unknown = JSON.parse(readStored('local', storageKey(person, group)) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter((key) => typeof key === 'string') : [])
  } catch {
    return new Set()
  }
}

export interface PlayedVideos {
  played: ReadonlySet<string>
  markPlayed: (fileKey: string) => void
  /** Превью не открылось: такое видео решение не держит (на нём «Не загрузилось»). */
  failed: ReadonlySet<string>
  markFailed: (fileKey: string) => void
}

export function usePlayedVideos(group: string): PlayedVideos {
  const person = useSession().data?.person.id
  const [state, setState] = useState(() => ({
    key: `${person}:${group}`,
    played: readPlayed(person, group),
    failed: new Set<string>(),
  }))
  const current =
    state.key === `${person}:${group}`
      ? state
      : { key: `${person}:${group}`, played: readPlayed(person, group), failed: new Set<string>() }
  if (current !== state) {
    setState(current)
  }
  const markPlayed = useCallback(
    (fileKey: string) =>
      setState((previous) => {
        if (previous.played.has(fileKey)) {
          return previous
        }
        const played = new Set([...previous.played, fileKey])
        if (person) {
          writeStored('local', storageKey(person, group), JSON.stringify([...played]))
        }
        return { ...previous, played }
      }),
    [person, group],
  )
  const markFailed = useCallback(
    (fileKey: string) =>
      setState((previous) => ({ ...previous, failed: new Set([...previous.failed, fileKey]) })),
    [],
  )
  return { played: current.played, markPlayed, failed: current.failed, markFailed }
}

/** Видео, которые держат решение: с превью, которое открывается или ещё собирается. */
export function videosToWatch(group: InboxGroup, failed: ReadonlySet<string> = new Set()) {
  return group.files.filter(
    (file) =>
      file.media === 'video' &&
      (typeof file.preview?.url === 'string' || Boolean(file.preview?.building)) &&
      !failed.has(file.key),
  )
}

/**
 * Список отдаёт группу без превью, а у большой — только первые файлы: пока она не пришла целиком,
 * неизвестно, что смотреть, и «Положить» закрыто. Иначе кнопка на миг открывалась бы до плеера.
 */
function stillLoading(group: InboxGroup): boolean {
  const videos = group.files.filter((file) => file.media === 'video')
  return (
    videos.some((file) => file.preview === undefined) || (group.video_count ?? 0) > videos.length
  )
}

/** «Сначала посмотрите видео · 2 из 8», пока не все видео группы открыты и включены. */
export function watchReason(
  group: InboxGroup,
  played: ReadonlySet<string>,
  failed: ReadonlySet<string> = new Set(),
): string | null {
  if (stillLoading(group)) {
    return 'Видео загружается'
  }
  const videos = videosToWatch(group, failed)
  const seen = videos.filter((file) => played.has(file.key)).length
  return seen < videos.length ? `Сначала посмотрите видео · ${seen} из ${videos.length}` : null
}
