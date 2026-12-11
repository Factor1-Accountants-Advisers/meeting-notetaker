import type { JSX } from 'react'
import { Minus, X } from 'lucide-react'

/**
 * Minimise and close for the frameless panel (frame: false in
 * src/main/window.ts). Windows no longer draws these, so the shell does.
 *
 * They sit at the top-LEFT of the panel on purpose: the capture card's own
 * Settings and avatar own the top-right corner, and two right-aligned clusters
 * stacked 40px apart read as one toolbar.
 *
 * Close asks main to call BrowserWindow.close(), which runs the existing
 * 'close' handler — hide to tray, not quit — exactly like Alt+F4.
 *
 * The generic `window.electron.ipcRenderer` bridge is used because the typed
 * preload API is outside this change's file scope. In the static renderer
 * preview there is no bridge and the buttons are inert.
 */
type WindowCommand = 'window:minimize' | 'window:close'

function send(command: WindowCommand): void {
  window.electron?.ipcRenderer?.send(command)
}

// 28px hit targets. Hover colours are per button rather than overridden by
// class order: equal-specificity utilities would silently tie.
const baseClass =
  'ui-control flex h-7 w-7 items-center justify-center rounded-md text-content-tertiary'

export function WindowControls(): JSX.Element {
  return (
    <div className="flex items-center gap-0.5" data-no-drag>
      <button
        type="button"
        title="Minimise"
        aria-label="Minimise window"
        onClick={() => send('window:minimize')}
        className={`${baseClass} hover:bg-bg-tertiary hover:text-content-primary`}
      >
        <Minus size={15} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        title="Close to tray"
        aria-label="Close window to tray"
        onClick={() => send('window:close')}
        className={`${baseClass} hover:bg-bg-danger hover:text-content-danger`}
      >
        <X size={15} strokeWidth={1.75} />
      </button>
    </div>
  )
}
