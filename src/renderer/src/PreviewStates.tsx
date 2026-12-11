import { useEffect, useState } from 'react'
import { LoginScreen } from './screens/LoginScreen'
import { EnrolmentGateScreen, type GateView } from './components/EnrolmentGateScreen'
import { EnrollmentModal } from './components/EnrollmentModal'
import type { StaffMember } from './data/mock'

/** Fixture for the enrolment wizard; no backend is reachable in this harness. */
const PREVIEW_PERSON: StaffMember = {
  id: 'preview.user@example.com',
  name: 'Joseph Guerrero',
  role: 'Adviser',
  tone: 'info',
  enrollment: 'not_enrolled',
  modelVersion: null
}

/**
 * Dev-only harness for the screens that render before the app shell: sign-in and
 * the voiceprint gate. They are unreachable in the normal sample-data preview
 * (PreviewApp skips auth entirely), which is exactly why they drifted.
 *
 *   npm run dev:states     then Ctrl+1 … Ctrl+5 to switch state
 *
 * Mounted by main.tsx only when import.meta.env.MODE === 'ui-states'. It is
 * never part of a production build path.
 */
const STATES: { label: string; view: GateView | null }[] = [
  { label: 'Sign in', view: null },
  { label: 'Gate: checking', view: { kind: 'checking' } },
  { label: 'Gate: sign in required', view: { kind: 'sign-in-required' } },
  { label: 'Gate: central unavailable', view: { kind: 'central-unavailable' } },
  { label: 'Gate: not enrolled', view: { kind: 'not-enrolled' } },
  { label: 'Enrolment wizard', view: { kind: 'not-enrolled' } }
]

const WIZARD_INDEX = STATES.length - 1

export function PreviewStates(): JSX.Element {
  const [index, setIndex] = useState(0)

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!event.ctrlKey || event.altKey || event.metaKey) return
      const next = Number(event.key) - 1
      if (!Number.isInteger(next) || next < 0 || next >= STATES.length) return
      event.preventDefault()
      setIndex(next)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const state = STATES[index]

  return (
    <div className="h-full bg-page text-content-primary">
      {state.view === null ? (
        <LoginScreen onSignedIn={() => undefined} />
      ) : (
        <>
          <EnrolmentGateScreen
            view={state.view}
            onSignIn={() => undefined}
            onRetry={() => undefined}
            onSignOut={() => undefined}
            onSetUpVoiceprint={() => undefined}
          />
          {index === WIZARD_INDEX && (
            <EnrollmentModal
              person={PREVIEW_PERSON}
              required
              onClose={() => undefined}
              onEnrolled={() => undefined}
            />
          )}
        </>
      )}
      {/* Which state is mounted, for the person taking screenshots. */}
      <p className="pointer-events-none absolute bottom-1 left-2 m-0 text-[10px] text-content-tertiary">
        {index + 1}/{STATES.length} · {state.label}
      </p>
    </div>
  )
}
