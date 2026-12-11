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
 * Overlays: the enrolment wizard is taller than the gate card it covers. It
 * cannot resize the window itself (the frame re-measures and undoes it), so it
 * announces its height and the frame reserves that space here, inside the block
 * it measures. The window then grows because the content grew.
 */
// 8px shadow margin + 1px edge (both sides), the 12px top padding, the 28px
// controls, and 24px padding above and below the content.
const FRAME_CHROME = (8 + 1) * 2 + 12 + 28 + 24 * 2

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
      <div className="flex shrink-0 justify-end px-4 pt-3">
        <WindowControls />
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-6">
        <div ref={contentRef} className="ui-enter w-full">
          {children}
          {reserved > 0 && <div aria-hidden="true" style={{ height: reserved }} />}
        </div>
      </div>
    </div>
  )
}
