import type { JSX } from 'react'
import { Minus, Settings, X } from 'lucide-react'
import { Avatar, initialsOf } from '../ui/Avatar'

/**
 * The panel's whole control cluster, in the order the panel is drawn:
 * avatar, minimise, Settings, close.
 *
 * It lives in the capture card's header because the window is frameless and has
 * no title bar of its own (docs/decisions/2026-12-11-floating-panel-window.md).
 * Splitting it from ../../components/shell/WindowControls is deliberate: that
 * one is the minimal pair for screens with no card header, this one carries the
 * app-level controls too.
 *
 * Close asks main for `window:close`, which runs BrowserWindow.close() and so
 * hits the existing handler — hide to tray, never quit.
 */
type WindowCommand = 'window:minimize' | 'window:close'

function send(command: WindowCommand): void {
  window.electron?.ipcRenderer?.send(command)
}

const buttonClass =
  'ui-control flex h-7 w-7 items-center justify-center rounded-md text-content-tertiary'

export function PanelControls({
  onOpenSettings,
  userName
}: {
  onOpenSettings?: () => void
  userName?: string
}): JSX.Element {
  return (
    <div className="flex shrink-0 items-center gap-1" data-no-drag>
      <span title={userName ?? 'Signed-in user'} className="mr-0.5">
        <Avatar initials={initialsOf(userName)} tone="brand" />
      </span>
      <button
        type="button"
        title="Minimise"
        aria-label="Minimise window"
        onClick={() => send('window:minimize')}
        className={`${buttonClass} hover:bg-bg-tertiary hover:text-content-primary`}
      >
        <Minus size={15} strokeWidth={1.75} />
      </button>
      {onOpenSettings ? (
        <button
          type="button"
          title="Settings"
          aria-label="Open settings"
          onClick={onOpenSettings}
          className={`${buttonClass} hover:bg-bg-secondary hover:text-content-secondary`}
        >
          <Settings size={16} strokeWidth={1.75} />
        </button>
      ) : null}
      <button
        type="button"
        title="Close to tray"
        aria-label="Close window to tray"
        onClick={() => send('window:close')}
        className={`${buttonClass} hover:bg-bg-danger hover:text-content-danger`}
      >
        <X size={15} strokeWidth={1.75} />
      </button>
    </div>
  )
}
