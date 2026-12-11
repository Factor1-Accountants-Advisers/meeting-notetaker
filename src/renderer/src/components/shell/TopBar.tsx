import { useEffect, useState } from 'react'
import { Spinner } from '../ui/Spinner'
import { WindowControls } from './WindowControls'

/**
 * The panel's chrome row — rendered only when it has something to hold.
 *
 * On Home there is deliberately no row: the capture card's own header carries
 * the panel's minimise/close inline with Settings and the avatar, so one row
 * holds everything. Rendering a second, mostly empty row above it was the
 * awkward gap between the controls and the card.
 *
 * On screens without a card header (Settings, Recording, enrolment) this row
 * returns with the window controls, and with live status when there is any.
 */
interface TopBarProps {
  recordingState?: 'idle' | 'recording' | 'processing'
  statusText?: string | null
  statusDetail?: string | null
  recordingStartedAt?: number | null
  recordingPausedAt?: number | null
  recordingPausedAccum?: number
  onOpenRecording?: (() => void) | null
  /** False when the screen's own header already carries the window controls. */
  showWindowControls?: boolean
}

/** Height of the row in px (h-10). AppShell adds it to the window size request. */
export const TOP_BAR_HEIGHT = 40

export function TopBar({
  recordingState = 'idle',
  statusText,
  statusDetail,
  recordingStartedAt,
  recordingPausedAt = null,
  recordingPausedAccum = 0,
  onOpenRecording,
  showWindowControls = true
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
    // Controls sit on the right, in the same corner as the capture card's
    // PanelControls, so minimise/close do not hop sides between Home and
    // Recording. The left column mirrors their width to keep the status centred.
    <header className="grid h-10 shrink-0 grid-cols-[58px_minmax(0,1fr)_auto] items-center gap-2 px-2">
      <span aria-hidden="true" />
      <div className="col-start-2 flex min-w-0 justify-center">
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
          <span className="sr-only">Meeting Notetaker window</span>
        )}
      </div>
      {showWindowControls ? <WindowControls /> : <span aria-hidden="true" />}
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
