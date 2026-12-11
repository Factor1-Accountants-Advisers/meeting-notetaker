import type { JSX } from 'react'

/**
 * The app's only spinner.
 *
 * Before this existed the renderer hand-rolled the same arc nine different ways
 * (`border-2 border-edge-tertiary border-t-brand-blue` in four files, three
 * icon substitutions, two sizes of Lucide `Loader2`) with inconsistent sizes
 * and one missing `motion-reduce`. Loading is a design decision, so it lives
 * here: change the arc once and every loading state follows.
 *
 * `scripts/verify-ui-feedback.ts` fails the build if a bare `animate-spin`
 * appears anywhere else in the renderer.
 */

export type SpinnerTone = 'brand' | 'inherit'

const TONE_CLASSES: Record<SpinnerTone, string> = {
  // Arc in brand blue on a quiet track — the default on app surfaces.
  brand: 'border-edge-tertiary border-t-brand-blue',
  // Takes its colour from the surrounding text, for use inside a filled button.
  // Not a fixed "white" arc: the primary button is dark in light mode and white
  // in dark mode, so any hardcoded colour disappears in one of the two themes.
  inherit: 'border-current border-t-transparent'
}

export interface SpinnerProps {
  /** Diameter in px. Matches the sizes the old hand-rolled arcs used: 14/16/20. */
  size?: number
  tone?: SpinnerTone
  /**
   * Accessible name. Supply it when the spinner is the ONLY thing conveying
   * progress (it then becomes a polite status region). Leave it off when the
   * surrounding text already says what is happening, so screen readers are not
   * told the same thing twice.
   */
  label?: string
  className?: string
}

export function Spinner({
  size = 16,
  tone = 'brand',
  label,
  className = ''
}: SpinnerProps): JSX.Element {
  return (
    <span
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={`inline-block shrink-0 animate-spin rounded-full border-2 motion-reduce:animate-none ${TONE_CLASSES[tone]} ${className}`}
      style={{ width: size, height: size }}
    />
  )
}
