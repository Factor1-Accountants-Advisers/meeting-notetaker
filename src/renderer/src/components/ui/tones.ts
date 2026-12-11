/** Semantic colour pairings used by pills, avatars, and icon squares. */
export type Tone = 'brand' | 'info' | 'success' | 'warning' | 'danger' | 'secondary'

export const toneClasses: Record<Tone, string> = {
  // The signed-in user's own avatar; the one place brand navy still carries an
  // identity rather than a status.
  brand: 'bg-brand-navy text-white',
  info: 'bg-bg-info text-content-info',
  success: 'bg-bg-success text-content-success',
  warning: 'bg-bg-warning text-content-warning',
  danger: 'bg-bg-danger text-content-danger',
  secondary: 'bg-bg-secondary text-content-secondary'
}
