import { useEffect, useRef, type ReactNode } from 'react'
import { Settings } from 'lucide-react'
import type { ScreenId } from '@renderer/lib/nav'
import { Avatar } from '../ui/Avatar'
import { TopBar } from './TopBar'

/**
 * Shell: a merged title strip (drag + live status only), the scrolling content,
 * and a quiet footer holding the two controls that used to sit in the title bar.
 *
 * The footer exists because of the window chrome decision recorded in
 * docs/decisions/2026-12-11-merged-window-chrome.md: Windows owns the
 * minimise/maximise/close glyphs and will not let us move them, so the only way
 * to stop the title bar reading as a toolbar was to take our own controls out
 * of it. A footer keeps them reachable on every screen without stealing height
 * from the top of the content card.
 */
interface AppShellProps {
  active: ScreenId | null
  onSelect: (id: ScreenId) => void
  recordingState?: 'idle' | 'recording' | 'processing'
  statusText?: string | null
  statusDetail?: string | null
  recordingStartedAt?: number | null
  recordingPausedAt?: number | null
  recordingPausedAccum?: number
  onOpenRecording?: (() => void) | null
  userName?: string
  children: ReactNode
}

/** Initials for the footer avatar; tolerates a missing or sparse name. */
function initialsOf(userName: string | undefined): string {
  const parts = (userName ?? '').split(' ').filter(Boolean)
  const letters = parts.slice(0, 2).map((part) => part[0])
  return letters.length > 0 ? letters.join('').toUpperCase() : '?'
}

export function AppShell({
  active,
  onSelect,
  recordingState = 'idle',
  statusText,
  statusDetail,
  recordingStartedAt,
  recordingPausedAt,
  recordingPausedAccum,
  onOpenRecording,
  userName,
  children
}: AppShellProps): JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const content = contentRef.current
    const footer = footerRef.current
    if (!content || typeof window.api?.setCompactWindowHeight !== 'function') return

    let frame = 0
    const syncWindowHeight = (): void => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        const contentHeight = Math.ceil(content.getBoundingClientRect().height)
        // The footer sits outside the measured content, so its height has to be
        // added or the window opens a footer too short and the content scrolls.
        const footerHeight = footer ? Math.ceil(footer.getBoundingClientRect().height) : 0
        window.api.setCompactWindowHeight(40 + 32 + contentHeight + footerHeight)
      })
    }
    const observer = new ResizeObserver(syncWindowHeight)
    observer.observe(content)
    if (footer) observer.observe(footer)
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
        <div className="mx-auto flex min-h-full w-full max-w-[652px] px-4 pt-1 max-[400px]:px-3">
          <div ref={contentRef} className="ui-enter my-auto w-full">
            {children}
          </div>
        </div>
      </main>
      <div
        ref={footerRef}
        data-no-drag
        className="flex shrink-0 items-center justify-end gap-1.5 px-4 pb-2.5 pt-1 max-[400px]:px-3"
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      >
        <button
          type="button"
          title="Settings"
          aria-label="Open settings"
          aria-pressed={active === 'settings'}
          onClick={() => onSelect('settings')}
          className={`ui-control flex h-7 w-7 items-center justify-center rounded-md ${
            active === 'settings'
              ? 'bg-bg-info text-content-info'
              : 'text-content-tertiary hover:bg-bg-secondary hover:text-content-secondary'
          }`}
        >
          <Settings size={16} strokeWidth={1.75} />
        </button>
        <span title={userName ?? 'Signed-in user'}>
          <Avatar initials={initialsOf(userName)} tone="brand" />
        </span>
      </div>
    </div>
  )
}
