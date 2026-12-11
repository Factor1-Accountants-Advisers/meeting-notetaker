import { Spinner } from './ui/Spinner'
import { AuthFrame } from './shell/AuthFrame'

/**
 * Staff voiceprint gate screen (IN-379). FD-2265: each failure names its real
 * cause — a lost Microsoft sign-in was previously headed "Voiceprint required",
 * which sent users looking for a voiceprint problem that did not exist.
 * "Voiceprint required" is reserved for a successfully checked, genuinely
 * unenrolled user.
 */
export type GateView =
  | { kind: 'checking' }
  | { kind: 'sign-in-required' }
  | { kind: 'central-unavailable' }
  | { kind: 'load-failed'; message: string | null }
  | { kind: 'not-enrolled' }

interface Props {
  view: GateView
  /** Interactive Microsoft sign-in (sign-in-required only). */
  onSignIn: () => void
  onRetry: () => void
  onSignOut: () => void
  signingIn?: boolean
  signInError?: string | null
  /**
   * "not-enrolled" only. The enrolment wizard normally opens over this screen by
   * itself, so this is a safety net: without it the state offers nothing but
   * "Sign out", and a user whose wizard failed to mount has no way forward.
   */
  onSetUpVoiceprint?: () => void
}

const NO_REENROL = 'You don’t need to record a new voiceprint.'
const LOAD_FAILED_FALLBACK =
  'Could not load your staff enrollment record. Check that the backend is running, then try again.'

const PRIMARY_BUTTON =
  'ui-control h-9 rounded-control bg-[var(--color-button-primary)] px-4 text-[14px] text-[var(--color-button-primary-text)] hover:bg-[var(--color-button-primary-hover)] disabled:cursor-not-allowed disabled:opacity-60'
const SECONDARY_BUTTON =
  'ui-control h-9 rounded-control border border-edge-secondary px-4 text-[14px] text-content-primary hover:bg-bg-secondary'

function copyFor(view: GateView): { heading: string; body: string } {
  switch (view.kind) {
    case 'checking':
      return {
        heading: 'Checking your voiceprint',
        body: 'Notetaker checks your Microsoft sign-in and voiceprint before you start.'
      }
    case 'sign-in-required':
      return {
        heading: 'Sign in again',
        body: `Notetaker needs you to sign in with Microsoft again before it can check your voiceprint. ${NO_REENROL}`
      }
    case 'central-unavailable':
      return {
        heading: 'Couldn’t check your voiceprint',
        body: `We couldn’t check your voiceprint right now. Check your connection and try again. ${NO_REENROL}`
      }
    case 'load-failed':
      return { heading: 'Couldn’t check your voiceprint', body: view.message ?? LOAD_FAILED_FALLBACK }
    case 'not-enrolled':
      return {
        heading: 'Voiceprint required',
        body:
          'Factor1 staff must enroll a voiceprint after Microsoft sign-in before using Notetaker. This helps identify speakers accurately in meeting transcripts.'
      }
  }
}

export function EnrolmentGateScreen({
  view,
  onSignIn,
  onRetry,
  onSignOut,
  signingIn = false,
  signInError = null,
  onSetUpVoiceprint
}: Props): JSX.Element {
  const { heading, body } = copyFor(view)
  // Two different failures, two different weights. A service that cannot be
  // reached is a warning the user can retry; a record that will not load is an
  // error. Previously both were painted in the danger colour, which made
  // "check your connection" read like something had broken permanently.
  const tone = view.kind === 'load-failed' ? 'danger' : view.kind === 'central-unavailable' ? 'warning' : null
  return (
    <AuthFrame>
      <div className="w-full max-w-[440px] rounded-card border border-edge-tertiary bg-bg-primary p-6 text-center">
        <h1 className="m-0 text-[20px] font-medium leading-tight text-content-primary">{heading}</h1>
        <p
          className={
            tone === 'danger'
              ? 'mb-0 mt-4 rounded-control border border-edge-danger bg-bg-danger px-3 py-2 text-[12px] leading-relaxed text-content-danger'
              : tone === 'warning'
                ? 'mb-0 mt-4 rounded-control border border-edge-warning bg-bg-warning px-3 py-2 text-[12px] leading-relaxed text-content-warning'
                : 'mx-auto mb-0 mt-2.5 max-w-[400px] text-[13px] leading-relaxed text-content-secondary'
          }
        >
          {body}
        </p>
        {view.kind === 'checking' && (
          <p
            className="mb-0 mt-4 flex items-center justify-center gap-2 text-[13px] text-content-secondary"
            role="status"
            aria-live="polite"
          >
            <Spinner size={16} />
            Loading your enrollment status…
          </p>
        )}
        {view.kind === 'sign-in-required' && signInError && (
          <p
            role="alert"
            className="mb-0 mt-4 rounded-control border border-edge-danger bg-bg-danger px-3 py-2 text-[12px] leading-relaxed text-content-danger"
          >
            {signInError}
          </p>
        )}
        <div className="mt-5 flex items-center justify-center gap-2">
        {view.kind === 'sign-in-required' && (
          <button type="button" disabled={signingIn} onClick={onSignIn} className={PRIMARY_BUTTON}>
            {signingIn ? 'Signing in…' : 'Sign in again'}
          </button>
        )}
        {view.kind === 'not-enrolled' && onSetUpVoiceprint && (
          <button type="button" onClick={onSetUpVoiceprint} className={PRIMARY_BUTTON}>
            Set up voiceprint
          </button>
        )}
        {tone !== null && (
          <button type="button" onClick={onRetry} className={PRIMARY_BUTTON}>
            Try again
          </button>
        )}
        <button type="button" onClick={onSignOut} className={SECONDARY_BUTTON}>
          Sign out
        </button>
        </div>
      </div>
    </AuthFrame>
  )
}
