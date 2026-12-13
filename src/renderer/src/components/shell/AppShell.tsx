import { useEffect, useRef, type ReactNode } from 'react'
import { TOP_BAR_HEIGHT, TopBar } from './TopBar'

/**
 * Shell for the floating panel: the panel's top row (window controls + live
 * status), then the content. No footer, no navigation.
 *
 * The window itself is frameless and transparent (src/main/window.ts). The
 * rounded, shadowed surface is #root (assets/index.css), so the boot, sign-in
 * and enrolment screens — which render outside this shell — sit on the same
 * panel. The whole surface is a drag region; interactive elements opt out.
 *
 * The Home capture card is `Card variant="flat"` and runs edge to edge on the
 * panel surface, carrying Settings and the avatar in its own top-right corner.
 */

/**
 * Transparent margin between the window edge and the panel, in px, so the
 * panel's outer shadow has room to render. Must equal --panel-inset in
 * assets/index.css.
 */
const PANEL_INSET = 8

/** The panel's 1px edge (border on #root). */
const PANEL_EDGE = 1
interface AppShellProps {
  recordingState?: 'idle' | 'recording' | 'processing'
  statusText?: string | null
  statusDetail?: string | null
  recordingStartedAt?: number | null
  recordingPausedAt?: number | null
  recordingPausedAccum?: number
  onOpenRecording?: (() => void) | null
  /**
   * True when the active screen's own header carries the panel's window
   * controls, so this shell must not draw a second row for them. Home does
   * (the capture card header holds minimise/close beside Settings and the
   * avatar); Settings, Recording and the enrolment screens do not.
   */
  windowControlsInContent?: boolean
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
  windowControlsInContent = false,
  children
}: AppShellProps): JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLElement>(null)

  const hasStatus = recordingState !== 'idle' || Boolean(statusText)
  // No row at all when the screen carries its own controls and nothing is
  // happening: that empty 40px band was the gap between the window controls and
  // the capture card.
  const showChromeRow = hasStatus || !windowControlsInContent
  const chromeRowHeight = showChromeRow ? TOP_BAR_HEIGHT : 0

  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof window.api?.setCompactWindowHeight !== 'function') return

    let frame = 0
    const syncWindowHeight = (): void => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        const contentHeight = Math.ceil(content.getBoundingClientRect().height)
        // Window content height = the transparent shadow margin and 1px edge
        // above and below the panel + the chrome row when it exists + the screen
        // itself. No breathing room: the panel's own padding is the only space
        // around the content, so there is no dead band above or below it.
        // Main clamps the result to 320–680px.
        window.api.setCompactWindowHeight(
          (PANEL_INSET + PANEL_EDGE) * 2 + chromeRowHeight + contentHeight
        )
      })
    }
    const observer = new ResizeObserver(syncWindowHeight)
    observer.observe(content)
    syncWindowHeight()

    return () => {
      observer.disconnect()
      window.cancelAnimationFrame(frame)
    }
  }, [chromeRowHeight])

  // A scrolling area cannot also be a drag region (its scrollbar would move
  // the window), so mark it while it overflows; CSS turns dragging off there.
  useEffect(() => {
    const scroller = scrollerRef.current
    const content = contentRef.current
    if (!scroller || !content) return

    const syncOverflow = (): void => {
      scroller.toggleAttribute('data-scrolls', scroller.scrollHeight > scroller.clientHeight + 1)
    }
    const observer = new ResizeObserver(syncOverflow)
    observer.observe(scroller)
    observer.observe(content)
    syncOverflow()

    return () => observer.disconnect()
  }, [])

  return (
    <div className="flex h-full flex-col bg-page text-content-primary">
      {showChromeRow && (
        <TopBar
          recordingState={recordingState}
          statusText={statusText}
          statusDetail={statusDetail}
          recordingStartedAt={recordingStartedAt}
          recordingPausedAt={recordingPausedAt}
          recordingPausedAccum={recordingPausedAccum}
          onOpenRecording={onOpenRecording}
          showWindowControls={!windowControlsInContent}
        />
      )}
      <main ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[652px]">
          <div ref={contentRef} className="ui-enter my-auto w-full px-4 py-4">
            {children}
          </div>
        </div>
      </main>
    </div>
  )
}
