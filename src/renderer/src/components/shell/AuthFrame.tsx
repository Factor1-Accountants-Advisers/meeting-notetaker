import { useEffect, useRef, useState, type ReactNode } from 'react'
import { WindowControls } from './WindowControls'

/**
 * Frame for the screens that render before the app shell exists: sign-in and
 * the enrolment gate.
 *
 * They sit on the same floating panel (#root) as everything else, so they need
 * the same three things the shell provides: the panel's minimise/close controls
 * (a frameless window has no other way to close with a mouse), the 16px gutter,
 * and content-sized window height — without the last one these screens open in a
 * default 560px window with dead space above and below the card.
 *
 * Layout: the controls occupy a band at the top, so centring the content in the
 * space *below* them pushes it down and leaves visibly more air above than
 * below. A matching empty band under the content restores the symmetry, and the
 * window shrinks to suit.
 *
 * Overlays: the enrolment wizard is taller than the gate card it covers. It
 * announces its height and the frame reserves the shortfall here, inside the
 * block it measures.
 */
// 8px shadow margin + 1px edge (both sides), the controls band (12px top padding
// + 28px controls), 20px padding above and below the content, and the matching
// 40px band beneath it.
const CONTROLS_BAND = 40
const FRAME_CHROME = (8 + 1) * 2 + CONTROLS_BAND + 20 * 2 + CONTROLS_BAND

const OVERLAY_OPEN = 'mn:overlay-open'
const OVERLAY_CLOSE = 'mn:overlay-close'

export function AuthFrame({ children }: { children: ReactNode }): JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null)
  const [reserved, setReserved] = useState(0)

  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof window.api?.setCompactWindowHeight !== 'function') return

    let frame = 0
    const sync = (): void => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        const height = Math.ceil(content.getBoundingClientRect().height)
        window.api.setCompactWindowHeight(FRAME_CHROME + height)
      })
    }
    const observer = new ResizeObserver(sync)
    observer.observe(content)
    sync()

    return () => {
      observer.disconnect()
      window.cancelAnimationFrame(frame)
    }
  }, [])

  useEffect(() => {
    const onOpen = (event: Event): void => {
      const detail = (event as CustomEvent<{ height?: number }>).detail
      const wanted = detail?.height ?? 480
      // The card behind is still measured, so only the shortfall needs reserving.
      const current = contentRef.current?.getBoundingClientRect().height ?? 0
      setReserved(Math.max(0, Math.ceil(wanted - current)))
    }
    const onClose = (): void => setReserved(0)
    window.addEventListener(OVERLAY_OPEN, onOpen)
    window.addEventListener(OVERLAY_CLOSE, onClose)
    return () => {
      window.removeEventListener(OVERLAY_OPEN, onOpen)
      window.removeEventListener(OVERLAY_CLOSE, onClose)
    }
  }, [])

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-end pt-3 pr-4">
        <WindowControls />
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-5">
        <div ref={contentRef} className="ui-enter flex w-full flex-col items-center">
          {children}
          {reserved > 0 && <div aria-hidden="true" style={{ height: reserved }} />}
        </div>
      </div>
      {/* Mirrors the controls band so the content is optically centred in the
          panel rather than centred in what is left over underneath it. */}
      <div aria-hidden="true" className="h-10 shrink-0" />
    </div>
  )
}
