import { useEffect, useState } from 'react'
import { Spinner } from '../ui/Spinner'

/**
 * The top strip is now only two things: a drag region, and live recording
 * status. Brand, Settings and the avatar moved into the shell footer so the top
 * of the window reads as a plain edge rather than a toolbar.
 *
 * Windows still owns the minimise/maximise/close glyphs in the same strip — see
 * `titleBarOverlay` in src/main/window.ts — so the padding-right reserved for
 * them stays. We cannot move or restyle those, only merge their fill into the
 * canvas, which is what makes this look borderless without losing snap layouts.
 */
interface TopBarProps {
  recordingState?: 'idle' | 'recording' | 'processing'
  statusText?: string | null
  statusDetail?: string | null
  recordingStartedAt?: number | null
  recordingPausedAt?: number | null
  recordingPausedAccum?: number
  onOpenRecording?: (() => void) | null
}

export function TopBar({
  recordingState = 'idle',
  statusText,
  statusDetail,
  recordingStartedAt,
  recordingPausedAt = null,
  recordingPausedAccum = 0,
  onOpenRecording
}: TopBarProps): JSX.Element {
  const [now, setNow] = useState(Date.now())
  const recording = recordingState === 'recording'
  const processing = recordingState === 'processing'
  const visibleStatus =
    statusText ?? (recording ? 'Recording' : processing ? 'Processing recording' : null)
  const recordingElapsed =
    recording && recordingStartedAt
      ? formatElapsed(
          (recordingPausedAt ?? now) - recordingStartedAt - recordingPausedAccum
        )
      : null

  useEffect(() => {
    if (!recording || recordingPausedAt !== null) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(id)
  }, [recording, recordingPausedAt])

  return (
    <header
      className="mn-topbar flex h-10 shrink-0 items-center justify-center px-3"
      style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      {visibleStatus ? (
        <button
          type="button"
          disabled={!recording || !onOpenRecording}
          onClick={recording ? onOpenRecording ?? undefined : undefined}
          className={`flex min-w-0 max-w-full items-center justify-center gap-[7px] rounded-[10px] px-2.5 py-1 text-[12px] ${
            recording
              ? 'bg-bg-warning text-content-primary hover:opacity-90'
              : 'text-content-secondary'
          } disabled:cursor-default ${recording ? 'ui-control' : ''}`}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          {recording ? (
            <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--color-button-stop)]" />
          ) : processing ? (
            <Spinner size={14} />
          ) : null}
          <span className="min-w-0 truncate">
            {processing ? (
              <strong className="font-medium text-content-primary">{visibleStatus}</strong>
            ) : recording ? (
              <span className="mn-recording-label">{visibleStatus}</span>
            ) : (
              visibleStatus
            )}
            {processing && statusDetail ? (
              <span className="mn-processing-detail text-content-tertiary"> · {statusDetail}</span>
            ) : null}
          </span>
          {recordingElapsed ? (
            <strong className="shrink-0 font-medium tabular-nums">{recordingElapsed}</strong>
          ) : null}
        </button>
      ) : (
        // Nothing to say, but the drag region still needs to be reachable by
        // assistive tech as a landmark rather than an empty div.
        <span className="sr-only">Meeting Notetaker window</span>
      )}
    </header>
  )
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const hh = String(hours).padStart(2, '0')
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}
