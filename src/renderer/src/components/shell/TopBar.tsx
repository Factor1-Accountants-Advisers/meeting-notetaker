import { useEffect, useState } from 'react'
import { GripHorizontal } from 'lucide-react'
import { Spinner } from '../ui/Spinner'
import { WindowControls } from './WindowControls'

/**
 * The top row of the floating panel: the panel's own minimise/close on the
 * left, live recording status in the centre, and an empty column on the right
 * that mirrors the controls so the status stays centred.
 *
 * This is not a title bar. The window is frameless (src/main/window.ts) and the
 * whole panel surface is the drag region (#root in assets/index.css); this row
 * is simply where the panel's chrome lives. With no status to show, the centre
 * carries a grip mark so the panel visibly reads as something you can pick up.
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

/** Height of the row in px (h-10). AppShell adds it to the window size request. */
export const TOP_BAR_HEIGHT = 40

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
    // 58px side columns = two 28px controls + their 2px gap, mirrored on the
    // right so the status pill is centred on the panel, not on the leftover.
    <header className="grid h-10 shrink-0 grid-cols-[58px_minmax(0,1fr)_58px] items-center gap-2 px-2">
      <WindowControls />
      <div className="flex min-w-0 justify-center">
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
          <>
            {/* Decorative: the drag affordance is the whole panel; the grip
                only makes it discoverable. */}
            <GripHorizontal
              size={16}
              strokeWidth={1.75}
              aria-hidden="true"
              className="text-content-tertiary opacity-60"
            />
            <span className="sr-only">Meeting Notetaker window</span>
          </>
        )}
      </div>
      <span aria-hidden="true" />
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
