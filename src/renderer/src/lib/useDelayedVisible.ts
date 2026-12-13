import { useEffect, useState } from 'react'

/**
 * How long a wait may last before the app admits to it.
 *
 * Under this threshold the user reads the change as instant, so showing a
 * spinner or skeleton for 60ms is a flicker that makes the app feel *less*
 * responsive than it is. Above it, silence is worse: the user assumes the click
 * missed.
 */
export const LOADING_PATIENCE_MS = 150

/**
 * True only once `active` has been true for `delayMs`, and false the instant it
 * goes false.
 *
 * Use for content-area loading (lists, rows, cards). Do NOT use it to defer
 * feedback for something the user just clicked — a button's own spinner should
 * start immediately, or the click feels dropped.
 */
export function useDelayedVisible(active: boolean, delayMs = LOADING_PATIENCE_MS): boolean {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (!active) {
      setVisible(false)
      return
    }
    const id = window.setTimeout(() => setVisible(true), delayMs)
    return () => window.clearTimeout(id)
  }, [active, delayMs])

  return visible
}
