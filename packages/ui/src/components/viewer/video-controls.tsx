import { formatDuration } from '@contentops/contracts/format'
import { PauseIcon, PlayIcon, Volume2Icon, VolumeXIcon } from 'lucide-react'
import { Button } from '../button'
import { segmentAt, type TimelineSegment, TimelineTrack } from '../timeline-track'

interface VideoControlsProps {
  durationSeconds: number
  positionSeconds: number
  playing: boolean
  onPlayingChange: (playing: boolean) => void
  onSeek: (seconds: number) => void
  /** Играть нечего: превью ещё нет. Место управления остаётся, ничего не прыгает. */
  disabled?: boolean
  /** Хронология, если она внесена: дорожка отрезков над управлением. */
  timeline?: readonly TimelineSegment[]
  /** Звук: кнопка справа от времени, если её ждут. */
  muted?: boolean
  onMutedChange?: (muted: boolean) => void
}

/**
 * Управление видео: пауза, дорожка и время, над ними — хронология, если она есть.
 * Играет превью, `<video>` на странице один.
 */
export function VideoControls({
  durationSeconds,
  positionSeconds,
  playing,
  onPlayingChange,
  onSeek,
  disabled = false,
  timeline,
  muted,
  onMutedChange,
}: VideoControlsProps) {
  const segment = timeline ? segmentAt(timeline, positionSeconds) : undefined
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4">
      {timeline && timeline.length > 0 ? (
        <div className="flex items-center gap-3 pl-12">
          <TimelineTrack
            durationSeconds={durationSeconds}
            segments={timeline}
            positionSeconds={positionSeconds}
            onSeek={onSeek}
            className="flex-1"
          />
          <span className="w-40 shrink-0 truncate text-muted-foreground text-sm">
            {segment?.label}
          </span>
        </div>
      ) : null}
      <div className="flex items-center gap-3">
        <Button
          variant="bar"
          size="icon"
          aria-label={playing ? 'Пауза' : 'Играть'}
          disabled={disabled}
          onClick={() => onPlayingChange(!playing)}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </Button>
        <input
          type="range"
          min={0}
          max={durationSeconds}
          step="any"
          value={Math.min(positionSeconds, durationSeconds)}
          disabled={disabled}
          onChange={(event) => onSeek(Number(event.target.value))}
          aria-label="Позиция"
          className="h-1 min-w-0 flex-1 cursor-pointer accent-foreground disabled:cursor-default disabled:opacity-40"
        />
        <span className="shrink-0 text-muted-foreground text-sm tabular-nums">
          {formatDuration(positionSeconds)} / {formatDuration(durationSeconds)}
        </span>
        {onMutedChange ? (
          <Button
            variant="bar"
            size="icon"
            aria-label={muted ? 'Включить звук' : 'Выключить звук'}
            aria-pressed={muted === true}
            disabled={disabled}
            onClick={() => onMutedChange(!muted)}
          >
            {muted ? <VolumeXIcon /> : <Volume2Icon />}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
