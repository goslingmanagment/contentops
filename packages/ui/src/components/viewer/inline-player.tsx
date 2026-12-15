import { cn } from 'cn'
import { useEffect, useRef, useState } from 'react'
import { DarkSurface } from '../dark-surface'
import { VideoControls } from './video-controls'
import type { ViewerFile } from './viewer-file'
import { MediaFrame, MediaNotice, MediaStill } from './viewer-media'

/** Куда перейти: `nonce` новый у каждого нажатия, даже на тот же момент. */
export interface PlayerSeek {
  seconds: number
  nonce: number
}

interface InlinePlayerProps {
  file: ViewerFile
  /** Нажатие на момент («3:42»): перемотать и играть. */
  seek?: PlayerSeek | null
  /** Видео заиграло: человек его открыл и включил. */
  onPlay?: () => void
  /** Превью не открылось: видео не держит решение, на месте — «Не загрузилось». */
  onFailed?: () => void
  className?: string
}

/**
 * Видео прямо в панели (DESIGN §4.8): тот же кадр, постер и управление, что у просмотра, со
 * звуком с первого нажатия. На странице играет одно видео: заигравшее где-то ещё ставит это на
 * паузу, и наоборот. Перемотка идёт по `preview.mp4` диапазонами — длинный ролик не качается
 * целиком.
 */
export function InlinePlayer({ file, seek, onPlay, onFailed, className }: InlinePlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState<number | undefined>(undefined)
  const [muted, setMuted] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const playable = typeof file.src === 'string' && !failed

  // Новый файл — с начала.
  const key = `${file.seed}\n${file.src ?? ''}`
  const [shown, setShown] = useState(key)
  if (shown !== key) {
    setShown(key)
    setPlaying(false)
    setPosition(0)
    setDuration(undefined)
    setFailed(false)
  }

  // Одно играющее видео на странице: чужое «play» ставит это на паузу.
  useEffect(() => {
    const onAnyPlay = (event: Event) => {
      const video = videoRef.current
      if (video && event.target !== video && !video.paused) {
        video.pause()
      }
    }
    document.addEventListener('play', onAnyPlay, true)
    return () => document.removeEventListener('play', onAnyPlay, true)
  }, [])

  useEffect(() => {
    const video = videoRef.current
    if (!seek || !video) {
      return
    }
    video.currentTime = seek.seconds
    setPosition(seek.seconds)
    void start(video)
  }, [seek])

  // The browser cannot play it (no codec): it is a preview that did not open, not a pause.
  const start = (video: HTMLVideoElement) =>
    video.play().catch((error: unknown) => {
      setPlaying(false)
      const name = error instanceof DOMException ? error.name : ''
      if (name !== 'NotAllowedError' && name !== 'AbortError') {
        setFailed(true)
        onFailed?.()
      }
    })

  const toggle = () => {
    const video = videoRef.current
    if (!video) {
      return
    }
    if (video.paused || video.ended) {
      void start(video)
    } else {
      video.pause()
    }
  }

  return (
    <DarkSurface className={cn('flex flex-col gap-2 rounded-xl bg-viewer pt-2 pb-1', className)}>
      <div className="flex h-60 items-center justify-center px-2 [container-type:size]">
        <MediaFrame file={file}>
          <MediaStill file={file} />
          {playable ? (
            <video
              key={`${key}\n${attempt}`}
              ref={videoRef}
              src={file.src ?? undefined}
              poster={file.poster ?? file.thumb ?? undefined}
              preload="metadata"
              playsInline
              muted={muted}
              onClick={toggle}
              onLoadedMetadata={(event) => {
                const video = event.currentTarget
                if (Number.isFinite(video.duration)) {
                  setDuration(video.duration)
                }
              }}
              onPlay={() => {
                setPlaying(true)
                onPlay?.()
              }}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
              onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
              onError={() => {
                setFailed(true)
                onFailed?.()
              }}
              className="absolute inset-0 size-full cursor-pointer object-contain"
            />
          ) : null}
          <MediaNotice
            file={file}
            failed={failed}
            onRetry={() => {
              setFailed(false)
              setAttempt((value) => value + 1)
            }}
          />
        </MediaFrame>
      </div>
      <VideoControls
        durationSeconds={file.durationSeconds ?? duration ?? 0}
        positionSeconds={position}
        playing={playing}
        onPlayingChange={toggle}
        onSeek={(seconds) => {
          setPosition(seconds)
          if (videoRef.current) {
            videoRef.current.currentTime = seconds
          }
        }}
        disabled={!playable}
        muted={muted}
        onMutedChange={setMuted}
      />
    </DarkSurface>
  )
}
