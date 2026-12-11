import type { JSX } from 'react'
import { AudioLines } from 'lucide-react'
import { Spinner } from '../ui/Spinner'
import { WindowControls } from './WindowControls'

/**
 * The first frame of the app, shown while main confirms a usable Microsoft
 * sign-in (`!authChecked` in App.tsx).
 *
 * This replaced a bare centred spinner on the page background. It is
 * deliberately cheap: no network, no fonts, no animation beyond the spinner and
 * the shared `ui-enter` fade, because it renders before anything else works.
 *
 * It stays up rather than fading out on a timer — the app shell replaces it in
 * the same commit that flips `authChecked`, so there is no gap to cover.
 */
export function BootScreen({
  detail = 'Checking your Microsoft sign-in…'
}: {
  detail?: string
}): JSX.Element {
  return (
    <div className="ui-enter relative flex h-full flex-col items-center justify-center gap-3 bg-page px-6 text-center">
      {/* Same place as in the app shell's top row: the window is frameless, so
          without these a hung sign-in check leaves nothing to close. */}
      <div className="absolute left-2 top-1.5">
        <WindowControls />
      </div>
      <span className="flex h-12 w-12 items-center justify-center rounded-[14px] bg-brand-navy text-white">
        <AudioLines size={24} strokeWidth={1.75} />
      </span>
      <div className="flex flex-col gap-1">
        <h1 className="text-[18px] font-medium text-content-primary">Meeting Notetaker</h1>
        {/* One polite status region, so a screen reader hears the app is
            starting rather than silence. The spinner is decoration here. */}
        <p className="flex items-center justify-center gap-2 text-[13px] text-content-tertiary" role="status" aria-live="polite">
          <Spinner size={14} />
          <span>{detail}</span>
        </p>
      </div>
    </div>
  )
}
