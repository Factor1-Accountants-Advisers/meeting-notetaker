import { useEffect, useState } from 'react'
import { LoginScreen } from './screens/LoginScreen'
import { EnrolmentGateScreen, type GateView } from './components/EnrolmentGateScreen'
import { EnrollmentModal } from './components/EnrollmentModal'
import { AuthFrame } from './components/shell/AuthFrame'
import type { StaffMember } from './data/mock'

/**
 * Dev-only harness for the screens that render before the app shell: sign-in,
 * the voiceprint gate, and the enrolment wizard.
 *
 * They are unreachable in the normal sample-data preview (PreviewApp skips auth)
 * and only reachable in the real app by recording three samples with a
 * microphone, which is exactly why the wizard's terminal state was never
 * reviewed. It renders here with no backend and no microphone.
 *
 *   npm run dev:states     then Ctrl+1 … Ctrl+7 to switch state
 *
 * Mounted by main.tsx only when import.meta.env.MODE === 'ui-states'.
 */
const PREVIEW_PERSON: StaffMember = {
  id: 'preview.user@example.com',
  name: 'Joseph Guerrero',
  role: 'Adviser',
  tone: 'info',
  enrollment: 'not_enrolled',
  modelVersion: null
}

const CARD_STATES: { label: string; view: GateView }[] = [
  { label: 'Gate: checking', view: { kind: 'checking' } },
  { label: 'Gate: sign in required', view: { kind: 'sign-in-required' } },
  { label: 'Gate: central unavailable', view: { kind: 'central-unavailable' } },
  { label: 'Gate: not enrolled', view: { kind: 'not-enrolled' } }
]

export function PreviewStates(): JSX.Element {
  const total = CARD_STATES.length + 3
  const [index, setIndex] = useState(0)

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!event.ctrlKey || event.altKey || event.metaKey) return
      const next = Number(event.key) - 1
      if (!Number.isInteger(next) || next < 0 || next >= total) return
      event.preventDefault()
      setIndex(next)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [total])

  const wizardStep =
    index === total - 2 ? 'welcome' : index === total - 1 ? 'complete' : null
  // Index 0 is sign-in, so the gate cards start at 1 — the previous mapping was
  // off by one and silently rendered nothing for the last card.
  const card = index >= 1 && index <= CARD_STATES.length ? CARD_STATES[index - 1] : undefined
  const label =
    index === 0 ? 'Sign in' : wizardStep ? `Wizard: ${wizardStep}` : card?.label ?? ''

  return (
    <div className="h-full bg-page text-content-primary">
      {index === 0 ? (
        <LoginScreen onSignedIn={() => undefined} />
      ) : wizardStep ? (
        <AuthFrame>
          <EnrollmentModal
            person={PREVIEW_PERSON}
            required
            inline
            initialStep={wizardStep}
            onClose={() => undefined}
            onEnrolled={() => undefined}
          />
        </AuthFrame>
      ) : card ? (
        <EnrolmentGateScreen
          view={card.view}
          onSignIn={() => undefined}
          onRetry={() => undefined}
          onSignOut={() => undefined}
          onSetUpVoiceprint={() => undefined}
        />
      ) : null}
      <p className="pointer-events-none absolute bottom-1 left-2 m-0 text-[10px] text-content-tertiary">
        {index + 1}/{total} · {label}
      </p>
    </div>
  )
}
