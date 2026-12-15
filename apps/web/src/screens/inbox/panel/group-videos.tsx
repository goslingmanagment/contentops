import { formatDuration, type InboxGroup } from '@contentops/contracts'
import { ChoiceChips } from '@contentops/ui/components/choice-chips'
import { InfoSection } from '@contentops/ui/components/info-panel'
import { InlinePlayer, type PlayerSeek } from '@contentops/ui/components/viewer/inline-player'
import type { ReactNode } from 'react'
import { groupKind, viewerFileOf } from '../shared/draft-cover'
import type { PlayedVideos } from '../shared/played-videos'

interface GroupVideosProps {
  group: InboxGroup
  /** Видео, которое сейчас в плеере. */
  fileKey: string
  onFileKeyChange: (key: string) => void
  seek: PlayerSeek | null
  played: PlayedVideos
}

/**
 * Видео группы прямо в панели (DESIGN §4.8): КМ сам смотрит и слушает, прежде чем положить.
 * Несколько видео — выбор чипами («3 · 0:24»), открытые отмечены. Рядом — что агент увидел и
 * услышал в этом файле. Полный просмотр (`Space`) остаётся.
 */
export function GroupVideos({ group, fileKey, onFileKeyChange, seek, played }: GroupVideosProps) {
  const videos = group.files.filter((file) => file.media === 'video')
  const file = videos.find((video) => video.key === fileKey) ?? videos[0]
  if (!file) {
    return null
  }
  const told = group.markup?.files.find((entry) => entry.file_key === file.key)
  const noPreview =
    file.preview !== undefined && file.preview.url === null && !file.preview.building
  return (
    <InfoSection
      title={videos.length > 1 ? `Видео · ${videos.length}` : 'Видео'}
      aside={noPreview ? <span className="text-ink-3">превью нет — решение не держит</span> : null}
    >
      {videos.length > 1 ? (
        <ChoiceChips
          label="Какое видео"
          value={file.key}
          onChange={onFileKeyChange}
          choices={videos.map((video, index) => ({
            value: video.key,
            label: [
              played.played.has(video.key) ? '✓' : null,
              String(index + 1),
              video.duration_s ? formatDuration(video.duration_s) : null,
            ]
              .filter(Boolean)
              .join(' · '),
          }))}
        />
      ) : null}
      <InlinePlayer
        file={viewerFileOf(file, groupKind(group))}
        seek={seek}
        onPlay={() => played.markPlayed(file.key)}
        onFailed={() => played.markFailed(file.key)}
      />
      {told ? (
        <dl className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-base">
          {told.look ? <Told label="Что видно">{told.look}</Told> : null}
          {told.sound ? <Told label="Что слышно">{told.sound}</Told> : null}
        </dl>
      ) : null}
    </InfoSection>
  )
}

function Told({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground text-sm leading-6">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}
