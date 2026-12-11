import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Mic, MicOff, RotateCcw, Square, Upload, X } from 'lucide-react'
import { Pill } from '@renderer/components/ui/Pill'
import { Spinner } from '@renderer/components/ui/Spinner'
import { enrollPerson } from '@renderer/lib/api'
import {
  analyzeVoiceSample,
  blobToBase64,
  startClipRecorder,
  type ClipRecorder,
  type VoiceSampleQuality
} from '@renderer/lib/recorder'
import type { StaffMember } from '@renderer/data/mock'

const CLIPS_NEEDED = 3
const MIN_CLIP_SECONDS = 5
const MAX_CLIP_SECONDS = 20

const promptsFor = (name: string): string[] => {
  const displayName = name.trim() || 'the signed-in user'
  return [
    `Hi, this is ${displayName}. I’m setting up Notetaker so it can identify my voice in meeting transcripts. I usually speak with clients and colleagues about work progress, decisions, and follow-up actions.`,
    'Today I’m working on meeting notes, client updates, action items, and making sure everyone has clear next steps after each conversation.',
    'I’ll speak clearly for a few seconds in my normal meeting voice. The goal is to help Notetaker recognise me accurately without keeping the original recording.'
  ]
}

type RecState = 'idle' | 'recording' | 'checking' | 'denied' | 'saving'
type WizardStep = 'welcome' | 'consent' | 'sample-0' | 'sample-1' | 'sample-2' | 'complete'

interface Props {
  person: StaffMember
  onClose: () => void
  /** Fired only after the backend confirms enrollment. */
  onEnrolled: (updated: StaffMember) => void
  required?: boolean
  /**
   * Render as a normal block instead of a fixed overlay. Used when the wizard is
   * the whole screen (after sign-in) rather than something opened over the app:
   * the frame then measures it and the window is exactly the right height, with
   * no gate card peeking out behind and no reserved dead space.
   */
  inline?: boolean
  /**
   * Start on a given step. Only the screenshot harness uses this: the terminal
   * state is otherwise reachable only by recording three samples with a
   * microphone, which makes it awkward to review.
   */
  initialStep?: WizardStep
}

interface AcceptedClip {
  blob: Blob
  quality: VoiceSampleQuality
  source: 'recorded' | 'uploaded'
}

export function EnrollmentModal({
  person,
  onClose,
  onEnrolled,
  required = false,
  inline = false,
  initialStep = 'welcome'
}: Props): JSX.Element {
  // The wizard is an overlay, so the frame underneath keeps the window sized to
  // the gate card and clips it. Ask for room while open, and tell the frame to
  // re-measure when it closes — otherwise the window stays at wizard height.
  useEffect(() => {
    // Ask the frame to reserve room: this overlay is taller than the gate card
    // underneath, and the frame is what sizes the window.
    if (inline) return
    window.dispatchEvent(new CustomEvent('mn:overlay-open', { detail: { height: 480 } }))
    return () => {
      window.dispatchEvent(new Event('mn:overlay-close'))
    }
  }, [inline])
  const [step, setStep] = useState<WizardStep>(initialStep)
  const [clips, setClips] = useState<Array<AcceptedClip | null>>([null, null, null])
  const [state, setState] = useState<RecState>('idle')
  const [seconds, setSeconds] = useState(0)
  const [consented, setConsented] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [enrolledResult, setEnrolledResult] = useState<StaffMember | null>(null)
  // Identity preflight (3 Aug incident): the backend rejects enrolment when
  // the signed-in Microsoft account does not match the target person — but it
  // can only say so at submit time, AFTER all three samples are recorded.
  // Check up front so a mismatched or signed-out session is blocked before
  // the user does any work. Null = no problem found (or no IPC bridge, e.g.
  // browser preview, where blocking would be pure friction).
  const [identityBlock, setIdentityBlock] = useState<string | null>(null)
  const recorderRef = useRef<ClipRecorder | null>(null)

  useEffect(() => {
    if (typeof window.api?.getAuthStatus !== 'function') return
    let cancelled = false
    window.api
      .getAuthStatus()
      .then((status) => {
        if (cancelled) return
        const signedInEmail = (status.email ?? '').trim().toLowerCase()
        const target = person.id.trim().toLowerCase()
        if (!status.signedIn || !signedInEmail) {
          setIdentityBlock(
            'Your Microsoft sign-in is not available, so a voiceprint cannot be linked to your account. Sign in to Microsoft first, then start enrolment again.'
          )
        } else if (signedInEmail !== target) {
          setIdentityBlock(
            `The signed-in Microsoft account (${signedInEmail}) does not match this enrolment (${target}). Sign out and back in with the matching account before recording samples.`
          )
        } else {
          setIdentityBlock(null)
        }
      })
      .catch(() => {
        // Preflight is best-effort; the backend guard remains authoritative.
      })
    return () => {
      cancelled = true
    }
  }, [person.id])

  useEffect(() => {
    if (state !== 'recording') return
    const id = window.setInterval(() => setSeconds((s) => s + 1), 1000)
    return () => window.clearInterval(id)
  }, [state])

  useEffect(() => {
    if (state === 'recording' && seconds >= MAX_CLIP_SECONDS) void stopClip()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seconds, state])

  useEffect(() => () => recorderRef.current?.cancel(), [])

  const sampleIndex = step.startsWith('sample-') ? Number(step.slice('sample-'.length)) : -1
  const acceptedCount = clips.filter(Boolean).length
  const allClipsReady = acceptedCount === CLIPS_NEEDED

  const startClip = async (): Promise<void> => {
    if (identityBlock) return
    setError(null)
    try {
      recorderRef.current = await startClipRecorder()
      setSeconds(0)
      setState('recording')
    } catch {
      setState('denied')
      setError('Microphone access was blocked. Allow it in system settings and try again.')
    }
  }

  const stopClip = async (): Promise<void> => {
    const rec = recorderRef.current
    if (!rec || sampleIndex < 0) return
    recorderRef.current = null
    const blob = await rec.stop()
    setState('checking')
    const quality = await analyzeVoiceSample(blob, MIN_CLIP_SECONDS, MAX_CLIP_SECONDS)
    if (!quality.ok) {
      setState('idle')
      setError(quality.reason ?? 'This voice sample was not clear enough. Please retake it.')
      return
    }

    setClips((prev) => prev.map((item, i) => (i === sampleIndex ? { blob, quality, source: 'recorded' } : item)))
    setState('idle')
    setError(null)
  }

  const handleUpload = async (file: File): Promise<void> => {
    if (identityBlock || sampleIndex < 0 || state === 'saving') return
    setError(null)
    setState('checking')
    const quality = await analyzeVoiceSample(file, MIN_CLIP_SECONDS, MAX_CLIP_SECONDS)
    if (!quality.ok) {
      setState('idle')
      setError(quality.reason ?? 'This audio file was not clear enough. Please choose another clip.')
      return
    }
    setClips((prev) => prev.map((item, i) => (i === sampleIndex ? { blob: file, quality, source: 'uploaded' } : item)))
    setState('idle')
    setError(null)
  }

  const retakeCurrent = (): void => {
    if (sampleIndex < 0 || state === 'saving') return
    setClips((prev) => prev.map((item, i) => (i === sampleIndex ? null : item)))
    setError(null)
    setState('idle')
  }

  const goNext = async (): Promise<void> => {
    if (state === 'saving') return
    if (step === 'welcome') {
      setStep('consent')
      return
    }
    if (step === 'consent') {
      if (!consented) return
      setStep('sample-0')
      return
    }
    if (step.startsWith('sample-')) {
      if (sampleIndex < CLIPS_NEEDED - 1) {
        setStep(`sample-${sampleIndex + 1}` as WizardStep)
        setError(null)
        return
      }
      if (allClipsReady) await save()
    }
  }

  const goBack = (): void => {
    if (state === 'recording' || state === 'checking' || state === 'saving') return
    setError(null)
    if (step === 'consent') setStep('welcome')
    else if (step === 'sample-0') setStep('consent')
    else if (step === 'sample-1') setStep('sample-0')
    else if (step === 'sample-2') setStep('sample-1')
  }

  const save = async (): Promise<void> => {
    if (identityBlock || !consented || !allClipsReady) return
    setState('saving')
    setError(null)
    const readyClips = clips.filter((clip): clip is AcceptedClip => clip !== null)
    const mime = readyClips[0]?.blob.type || 'audio/webm'
    const b64 = await Promise.all(readyClips.map((clip) => blobToBase64(clip.blob)))
    // Derived from the clips themselves rather than a parallel array so a
    // recorded/uploaded mismatch can't slip in independent of what was
    // actually accepted per slot.
    const sources = readyClips.map((clip) => clip.source)
    try {
      const updated = await enrollPerson(person.id, b64, mime, sources, consented)
      if (updated) {
        // Hold on the completion page until the user dismisses it — an auto
        // timer here made the confirmation unreadable.
        setEnrolledResult(updated)
        setStep('complete')
        return
      }
    } catch (err) {
      setState('idle')
      setError(err instanceof Error ? err.message : 'Voiceprint enrollment failed.')
      return
    }

    setState('idle')
    setError('Voiceprint enrollment failed. Check that the backend is running and pyannoteAI is configured, then try again.')
  }

  const currentClip = sampleIndex >= 0 ? clips[sampleIndex] : null
  const nextDisabled =
    Boolean(identityBlock && step !== 'complete') ||
    state === 'recording' ||
    state === 'checking' ||
    state === 'saving' ||
    (step === 'consent' && !consented) ||
    (step.startsWith('sample-') && !currentClip)

  return (
    <div
      className={
        inline
          ? "flex w-full items-center justify-center"
          : "ui-backdrop fixed inset-0 z-[80] flex items-center justify-center bg-[var(--color-background-modal)] p-5"
      }
    >
      {/* Opaque surface: bg-primary is a 4% tint, so the gate screen behind was
          legible through the wizard. No aspect-square either — it forced a
          square card and clipped the content to the shorter side. */}
      <div className="ui-enter flex max-h-full w-full max-w-[480px] flex-col overflow-hidden rounded-card border border-edge-secondary bg-[var(--color-background-popover)]">
        <div className="border-b-[0.5px] border-edge-tertiary px-5 py-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="m-0 text-[16px] font-medium text-content-primary">
                {titleFor(step, person.name)}
              </h2>
              <p className="mb-0 mt-1 text-[12px] text-content-tertiary">{subtitleFor(step)}</p>
            </div>
            {!required && (
              <button
                type="button"
                aria-label="Close"
                onClick={onClose}
                disabled={state === 'saving'}
                className="text-content-tertiary hover:text-content-secondary disabled:opacity-45"
              >
                <X size={16} strokeWidth={1.75} />
              </button>
            )}
          </div>
          <Progress step={step} clips={clips} consented={consented} />
        </div>

        <div key={step} className="mn-step flex-1 min-h-0 px-5 py-5 overflow-auto">
          {identityBlock && step !== 'complete' && (
            <p className="mb-4 mt-0 rounded-md border-[0.5px] border-edge-danger bg-bg-danger px-3 py-2 text-[12px] leading-relaxed text-content-danger">
              {identityBlock}
            </p>
          )}
          {step === 'welcome' && <WelcomePage person={person} />}
          {step === 'consent' && (
            <ConsentPage
              consented={consented}
              onChange={(checked) => {
                setConsented(checked)
                setError(null)
              }}
            />
          )}
          {step.startsWith('sample-') && sampleIndex >= 0 && (
            <SamplePage
              index={sampleIndex}
              prompt={promptsFor(person.name)[sampleIndex]}
              clip={currentClip}
              state={state}
              seconds={seconds}
              error={error}
            />
          )}
          {step === 'complete' && <CompletePage />}

          {(error && !step.startsWith('sample-')) && (
            <p className="mb-0 mt-4 rounded-md border-[0.5px] border-edge-danger bg-bg-danger px-3 py-2 text-[12px] leading-relaxed text-content-danger">
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between border-t-[0.5px] border-edge-tertiary px-5 py-4">
          <button
            type="button"
            onClick={goBack}
            disabled={step === 'welcome' || step === 'complete' || state === 'recording' || state === 'checking' || state === 'saving'}
            className="flex items-center gap-1.5 rounded-md border-[0.5px] border-edge-secondary px-3 py-2 text-[13px] text-content-primary transition-colors hover:bg-bg-secondary disabled:cursor-not-allowed disabled:opacity-35"
          >
            <ArrowLeft size={14} strokeWidth={1.75} />
            Back
          </button>

          {step === 'complete' ? (
            <button
              type="button"
              onClick={() => enrolledResult && onEnrolled(enrolledResult)}
              className="ui-control flex items-center gap-1.5 rounded-control bg-[var(--color-button-primary)] px-3.5 py-2 text-[13px] text-[var(--color-button-primary-text)] hover:bg-[var(--color-button-primary-hover)]"
            >
              Start using Notetaker
              <ArrowRight size={14} strokeWidth={1.75} />
            </button>
          ) : step.startsWith('sample-') ? (
            <div className="flex items-center gap-2">
              {currentClip && (
                <button
                  type="button"
                  onClick={retakeCurrent}
                  disabled={state === 'saving'}
                  className="flex items-center gap-1.5 rounded-md border-[0.5px] border-edge-secondary px-3 py-2 text-[13px] text-content-primary transition-colors hover:bg-bg-secondary disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <RotateCcw size={14} strokeWidth={1.75} />
                  Retake
                </button>
              )}
              {!currentClip ? (
                <>
                  {(state === 'idle' || state === 'denied') && (
                    <label className="flex cursor-pointer items-center gap-1.5 rounded-md border-[0.5px] border-edge-secondary px-3 py-2 text-[13px] text-content-primary transition-colors hover:bg-bg-secondary">
                      <Upload size={14} strokeWidth={1.75} />
                      Upload a clip instead
                      <input
                        type="file"
                        accept="audio/*"
                        className="hidden"
                        onChange={(event) => {
                          const file = event.target.files?.[0] ?? null
                          event.target.value = ''
                          if (file) void handleUpload(file)
                        }}
                      />
                    </label>
                  )}
                  <SampleAction
                    state={state}
                    seconds={seconds}
                    index={sampleIndex}
                    onStart={() => void startClip()}
                    onStop={() => void stopClip()}
                  />
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void goNext()}
                  disabled={nextDisabled}
                  className="flex items-center gap-1.5 rounded-md border-[0.5px] border-edge-info bg-bg-info px-3.5 py-2 text-[13px] text-content-info transition-opacity disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {state === 'saving' ? (
                    <>
                      <Spinner size={14} />
                      Creating voiceprint…
                    </>
                  ) : (
                    <>
                      {step === 'sample-2' ? 'Create voiceprint' : 'Next'}
                      <ArrowRight size={14} strokeWidth={1.75} />
                    </>
                  )}
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void goNext()}
              disabled={nextDisabled}
              className="flex items-center gap-1.5 rounded-md border-[0.5px] border-edge-info bg-bg-info px-3.5 py-2 text-[13px] text-content-info transition-opacity disabled:cursor-not-allowed disabled:opacity-45"
            >
              {step === 'sample-2' ? 'Create voiceprint' : 'Next'}
              <ArrowRight size={14} strokeWidth={1.75} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function titleFor(step: WizardStep, name: string): string {
  if (step === 'welcome') return 'Welcome to Notetaker'
  if (step === 'consent') return 'Set up voice identification'
  if (step === 'complete') return 'Voiceprint ready'
  const index = Number(step.slice('sample-'.length)) + 1
  return `Voice sample ${index} of ${CLIPS_NEEDED} — ${name}`
}

function subtitleFor(step: WizardStep): string {
  if (step === 'welcome') return 'A quick setup step before you start recording meetings.'
  if (step === 'consent') return 'Voice samples help Notetaker identify you in transcripts.'
  if (step === 'complete') return 'Notetaker can now recognise your voice in transcripts.'
  return 'Read the prompt aloud in your normal meeting voice.'
}

function Progress({ step, clips, consented }: { step: WizardStep; clips: Array<AcceptedClip | null>; consented: boolean }): JSX.Element {
  const labels = ['Welcome', 'Consent', 'Sample 1', 'Sample 2', 'Sample 3', 'Done']
  const current = step === 'welcome' ? 0 : step === 'consent' ? 1 : step === 'complete' ? 5 : Number(step.slice('sample-'.length)) + 2
  return (
    <div className="mt-4 grid grid-cols-6 gap-1.5">
      {labels.map((label, index) => {
        const done = index === 0 || (index === 1 && consented) || (index >= 2 && index <= 4 && clips[index - 2]) || step === 'complete'
        const active = index === current
        return (
          <div key={label} className="min-w-0">
            <div
              className={`h-1.5 rounded-full transition-colors duration-300 ${
                done ? 'bg-edge-success' : active ? 'bg-edge-info' : 'bg-edge-tertiary'
              }`}
            />
            <div className={`mt-1 truncate text-[10px] ${active ? 'text-content-primary' : 'text-content-tertiary'}`}>
              {label}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function WelcomePage({ person }: { person: StaffMember }): JSX.Element {
  return (
    <div className="space-y-4">
      <p className="m-0 text-[13px] leading-relaxed text-content-secondary">
        Hi {person.name}. Notetaker records meetings, transcribes them, and helps identify speakers so notes are easier to review. Before you start, we'll set up your staff voiceprint. This is required for Factor1 staff and only takes a few short samples.
      </p>
    </div>
  )
}

function ConsentPage({ consented, onChange }: { consented: boolean; onChange: (checked: boolean) => void }): JSX.Element {
  return (
    <div className="space-y-4">
      <p className="m-0 text-[13px] leading-relaxed text-content-secondary">
        Your voice samples are used only to create a voiceprint that identifies you in meeting transcripts. The original recordings are deleted immediately after the voiceprint is created — only the voiceprint reference is stored, centrally and securely, so any Factor1 Notetaker can recognise you.
      </p>
      <label className="flex items-start gap-2 rounded-md border-[0.5px] border-edge-tertiary p-3 text-[12px] leading-relaxed text-content-secondary">
        <input
          type="checkbox"
          checked={consented}
          onChange={(event) => onChange(event.target.checked)}
          className="mt-0.5"
        />
        <span>I consent to Factor1 creating and storing voiceprints for staff speaker identification.</span>
      </label>
    </div>
  )
}

function SamplePage({
  index,
  prompt,
  clip,
  state,
  seconds,
  error,
}: {
  index: number
  prompt: string
  clip: AcceptedClip | null
  state: RecState
  seconds: number
  error: string | null
}): JSX.Element {
  return (
    <div className="space-y-4">
      <div className="rounded-md border-[0.5px] border-edge-tertiary bg-bg-secondary p-3">
        <div className="text-[12px] font-medium text-content-primary">Please read this aloud</div>
        <p className="mb-0 mt-2 text-[13px] leading-relaxed text-content-secondary">"{prompt}"</p>
      </div>

      <div className="grid grid-cols-3 gap-2">
        {Array.from({ length: CLIPS_NEEDED }, (_, i) => (
          <div
            key={i}
            className={`flex h-9 items-center justify-center gap-1.5 rounded-md border-[0.5px] text-[12px] ${
              i < index
                ? 'border-edge-success bg-bg-success text-content-success'
                : i === index && clip
                  ? 'border-edge-success bg-bg-success text-content-success'
                  : i === index && state === 'recording'
                    ? 'border-edge-danger bg-bg-danger text-content-danger'
                    : i === index
                      ? 'border-edge-info bg-bg-info text-content-info'
                      : 'border-edge-tertiary bg-bg-secondary text-content-tertiary'
            }`}
          >
            {(i < index || (i === index && clip)) ? <Check size={13} strokeWidth={2} /> : null}
            {i === index && state === 'recording' ? `0:${String(seconds).padStart(2, '0')}` : `Sample ${i + 1}`}
          </div>
        ))}
      </div>

      {state === 'checking' && (
        <p className="mb-0 flex items-center gap-2 text-[12px] text-content-secondary">
          <Spinner size={16} />
          Checking sample quality…
        </p>
      )}
      {state === 'saving' && (
        <p className="mb-0 flex items-center gap-2 text-[12px] text-content-secondary">
          <Spinner size={16} />
          Creating your voiceprint — this can take a minute or two. Keep the app open.
        </p>
      )}
      {state === 'denied' && (
        <p className="mb-0 flex items-center gap-1.5 text-[12px] text-content-danger">
          <MicOff size={13} strokeWidth={1.75} />
          Microphone access was blocked. Allow it in system settings and try again.
        </p>
      )}
      {error && <p className="mb-0 text-[12px] leading-relaxed text-content-danger">{error}</p>}
    </div>
  )
}

function SampleAction({
  state,
  seconds,
  index,
  onStart,
  onStop
}: {
  state: RecState
  seconds: number
  index: number
  onStart: () => void
  onStop: () => void
}): JSX.Element {
  if (state === 'recording') {
    return (
      <button
        type="button"
        onClick={onStop}
        disabled={seconds < MIN_CLIP_SECONDS}
        className="flex items-center gap-1.5 rounded-md border-[0.5px] border-edge-danger bg-bg-danger px-3.5 py-2 text-[13px] text-content-danger disabled:cursor-not-allowed disabled:opacity-45"
      >
        <Square size={14} strokeWidth={1.75} />
        Stop sample
      </button>
    )
  }
  if (state === 'checking') {
    return <span className="text-[13px] text-content-secondary">Checking…</span>
  }
  return (
    <button
      type="button"
      onClick={onStart}
      className="flex items-center gap-1.5 rounded-md border-[0.5px] border-edge-info bg-bg-info px-3.5 py-2 text-[13px] text-content-info"
    >
      <Mic size={15} strokeWidth={1.75} />
      Record sample {index + 1}
    </button>
  )
}

/**
 * The terminal state. It is the one moment in this flow where the user has done
 * something slightly anxious (recording their voice) and needs to be told
 * plainly that it worked and what happens next — so: one clear mark, one
 * sentence about the outcome, one quiet fact, and a single primary action.
 */
function CompletePage(): JSX.Element {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3.5 py-2 text-center">
      <span className="relative flex h-14 w-14 items-center justify-center">
        <span
          aria-hidden="true"
          className="mn-ring absolute inset-0 rounded-full border-2 border-[var(--color-border-success)]"
        />
        <span className="mn-check relative flex h-14 w-14 items-center justify-center rounded-full bg-bg-success text-content-success">
          <Check size={26} strokeWidth={2} />
        </span>
      </span>
      <div className="flex flex-col items-center gap-1.5">
        <p className="m-0 max-w-[360px] text-balance text-[13px] leading-relaxed text-content-secondary">
          Notetaker will recognise your voice in meeting transcripts. Only the
          voiceprint was stored; the recordings are already gone.
        </p>
        <p className="m-0 text-[12px] text-content-tertiary">
          You can record new samples any time from Settings.
        </p>
      </div>
      <Pill tone="success">Voiceprint active</Pill>
    </div>
  )
}
