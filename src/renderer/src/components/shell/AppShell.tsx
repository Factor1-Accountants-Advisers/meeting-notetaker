import { useEffect, useRef, type ReactNode } from 'react'
import { TopBar } from './TopBar'

/**
 * Shell: a merged title strip (drag + live status only), then the content.
 *
 * There is no footer and no navigation. Windows owns the minimise/maximise/close
 * glyphs and will not let them move (docs/decisions/2026-12-11-merged-window-chrome.md),
 * so instead of competing with them the shell gives the content the whole window:
 * the Home capture card runs edge to edge and carries the app-level controls in
 * its own top-right corner.
 *
 * The horizontal padding is deliberately zero. The window surface and the card
 * surface are the same colour, so any gutter would show up as the black band we
 * removed.
 */
interface AppShellProps {
  recordingState?: 'idle' | 'recording' | 'processing'
  statusText?: string | null
  statusDetail?: string | null
  recordingStartedAt?: number | null
  recordingPausedAt?: number | null
  recordingPausedAccum?: number
  onOpenRecording?: (() => void) | null
  children: ReactNode
}

export function AppShell({
  recordingState = 'idle',
  statusText,
  statusDetail,
  recordingStartedAt,
  recordingPausedAt,
  recordingPausedAccum,
  onOpenRecording,
  children
}: AppShellProps): JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof window.api?.setCompactWindowHeight !== 'function') return

    let frame = 0
    const syncWindowHeight = (): void => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        const contentHeight = Math.ceil(content.getBoundingClientRect().height)
        // 40 = title strip; the second 40 is the strip's own breathing room, as
        // before. No footer term: the footer no longer exists.
        window.api.setCompactWindowHeight(40 + 40 + contentHeight)
      })
    }
    const observer = new ResizeObserver(syncWindowHeight)
    observer.observe(content)
    syncWindowHeight()

    return () => {
      observer.disconnect()
      window.cancelAnimationFrame(frame)
    }
  }, [])

  return (
    <div className="flex h-full flex-col bg-page text-content-primary">
      <TopBar
        recordingState={recordingState}
        statusText={statusText}
        statusDetail={statusDetail}
        recordingStartedAt={recordingStartedAt}
        recordingPausedAt={recordingPausedAt}
        recordingPausedAccum={recordingPausedAccum}
        onOpenRecording={onOpenRecording}
      />
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[652px]">
          <div ref={contentRef} className="ui-enter my-auto w-full">
            {children}
          </div>
        </div>
      </main>
    </div>
  )
}
