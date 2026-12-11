import { useState } from 'react'
import { AudioWaveform, ShieldCheck } from 'lucide-react'
import { Spinner } from '../components/ui/Spinner'
import { AuthFrame } from '../components/shell/AuthFrame'

export interface User {
  name: string
  email: string
}

interface Props {
  onSignedIn: (user: User) => void
}

/**
 * Microsoft sign-in (requirements §4.1). Stub flow until Entra ID lands:
 * MSAL via the main process will replace the fake check, and the backend
 * will enforce group membership per the open item in requirements §10.
 */
export function LoginScreen({ onSignedIn }: Props): JSX.Element {
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const signIn = async (): Promise<void> => {
    setChecking(true)
    setError(null)

    try {
      if (typeof window.api?.signIn === 'function') {
        const result = await window.api.signIn()
        if (result.ok && result.name && result.email) {
          onSignedIn({ name: result.name, email: result.email })
          return
        }
        if (result.error && result.error !== 'MSAL config missing') {
          setError(result.error)
          setChecking(false)
          return
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Microsoft sign-in failed')
      setChecking(false)
      return
    }

    // Stub fallback only when MSAL is not configured (local/dev mode).
    // No real sign-in path available — prompt user to configure an account.
    setError('No Microsoft sign-in path available. Configure Entra ID credentials to sign in.')
    setChecking(false)
  }

  return (
    <AuthFrame>
      <div className="flex w-full max-w-[380px] flex-col items-center gap-5">
        <div className="flex flex-col items-center gap-2.5">
          <span className="flex h-12 w-12 items-center justify-center rounded-[14px] bg-brand-navy text-white">
            <AudioWaveform size={24} strokeWidth={1.75} />
          </span>
          <div className="flex flex-col items-center gap-0.5">
            <h1 className="m-0 text-[22px] font-medium leading-tight text-content-primary">
              Meeting Notetaker
            </h1>
            <p className="m-0 text-[12px] text-content-tertiary">Factor1 Accountants &amp; Advisers</p>
          </div>
        </div>

        <div className="w-full rounded-card border border-edge-tertiary bg-bg-primary p-5">
          {checking ? (
            <div className="flex flex-col items-center gap-2.5 py-3" role="status" aria-live="polite">
              <Spinner size={20} />
              <span className="text-[13px] text-content-secondary">Checking authorisation…</span>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={signIn}
                className="ui-control flex h-10 w-full items-center justify-center gap-2.5 rounded-control border border-edge-secondary bg-bg-secondary text-[14px] text-content-primary hover:bg-bg-tertiary"
              >
                <MicrosoftLogo />
                Sign in with Microsoft
              </button>
              <p className="mb-0 mt-3.5 flex items-start gap-1.5 text-[12px] leading-relaxed text-content-tertiary">
                <ShieldCheck size={14} strokeWidth={1.75} className="mt-0.5 shrink-0" />
                Authorised Factor1 staff only. Meetings routinely contain confidential client
                information — access is checked on every sign-in.
              </p>
              {error && (
                <p
                  role="alert"
                  className="mb-0 mt-3 rounded-control border border-edge-danger bg-bg-danger px-3 py-2 text-[12px] leading-relaxed text-content-danger"
                >
                  {error}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </AuthFrame>
  )
}

function MicrosoftLogo(): JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="0" y="0" width="10" height="10" fill="#f25022" />
      <rect x="11" y="0" width="10" height="10" fill="#7fba00" />
      <rect x="0" y="11" width="10" height="10" fill="#00a4ef" />
      <rect x="11" y="11" width="10" height="10" fill="#ffb900" />
    </svg>
  )
}
