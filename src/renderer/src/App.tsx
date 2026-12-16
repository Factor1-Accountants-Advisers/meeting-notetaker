import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { acknowledgeCallEnd, queueCallEnd, replayCallEndOutbox } from './lib/promptedCallEndOutbox'
import { findPromptedCallMeetingId, promptedCallRecoveryAction, resumeApprovedPromptedSharing, withPromptedCallEnded } from './lib/promptedCallRecovery'
import { shouldHandleAutoStop } from './lib/promptedCallStopGuard'
import { AppShell } from './components/shell/AppShell'
import {
  DiscardRecordingDialog, InviteeDecisionDialog, NotificationInbox, RecordingRecoveryDialog,
  RecordingRecoveryPicker, type RecordingRecoveryItem
} from './components/feedback/NotificationInbox'
import { inviteePromptPresentation, postCaptureNotification, type NotificationEvent } from './lib/notificationHistory'
import { useNotificationHistory } from './lib/useNotificationHistory'
import { AuthFrame } from './components/shell/AuthFrame'
import { BootScreen } from './components/shell/BootScreen'
import { EnrollmentModal } from './components/EnrollmentModal'
import { HomeScreen, type InviteeResurfacedCard } from './screens/HomeScreen'
import { SettingsScreen } from './screens/SettingsScreen'
import { VoiceprintAdminScreen } from './screens/VoiceprintAdminScreen'
import { LoginScreen, type User } from './screens/LoginScreen'
import { EnrolmentGateScreen, type GateView } from './components/EnrolmentGateScreen'
import { resolveEnrolmentGate, signInAgainOutcome, type GateOutcome } from './lib/enrolmentGate'
import { reconcileStartupUser } from './lib/startupUser'
import { RecordingScreen, type RecordingSession } from './screens/RecordingScreen'
import {
  createMeeting,
  deleteMeeting,
  emailNotes,
  ensureCurrentPerson,
  fetchEnrolmentStatus,
  fetchInvitees,
  fetchMeetingDtos,
  toneFor,
  fetchMeetings,
  fetchMeetingReview,
  postInviteeDecision,
  recordPromptedCallEnded,
  retryBlobDelivery,
  retryPipeline,
  saveTranscriptToSharePoint,
  resolveCallParticipants,
  uploadAudio,
  type EnrolmentStatus,
  type GraphMeetingMetadata,
  type ManualMeetingAttendee,
  type SystemAudioSegmentUpload
} from './lib/api'
import { capture, type CaptureStatus, type SystemSegment } from './lib/capture'
import { resolveDryRunMatch, formatDryRunLog } from './lib/audioRoutingDryRun'
import { chooseMicDeviceId } from './lib/micDeviceChoice'
import { deliveryOutcomeNotice } from './lib/deliveryNotice'
import {
  blobDeliveryNotice,
  BLOB_DELIVERY_FALLBACK,
  BLOB_DELIVERY_SLOW_POLL_AFTER_MS,
  BLOB_DELIVERY_TAKING_LONGER,
  type BlobDeliveryNotice,
  type BlobDeliveryState,
  type PostCaptureNotice
} from './lib/feedback'
import {
  canSendLater,
  DISMISSED_INVITEE_CARDS_KEY,
  emailingMessage,
  inviteeQuestion,
  parseDismissed,
  resurfaceKind,
  sendingLaterMessage,
  shouldPrompt,
  type InviteeCandidate,
  type InviteeDecisionSource
} from './lib/inviteePrompt'
import notificationChimeUrl from './assets/notification.wav'
import { loadPrefs } from './lib/prefs'
import { createSingleFlight } from './lib/singleFlight'
import { audioDurationSeconds, blobToBase64 } from './lib/recorder'
import { elapsedMs } from './screens/RecordingScreen'
import { useTheme } from './lib/theme'
import type { ScreenId } from './lib/nav'
import type { StaffMember } from './data/mock'

const USER_KEY = 'mn.user'

// Local icon/UI testing only. `npm run dev:test` sets this mode. Production
// builds never have DEV set, so the gate stays in force there.
const DEV_SKIP_ENROLMENT =
  import.meta.env.DEV && import.meta.env.MODE === 'skip-enrolment'

function loadUser(): User | null {
  try {
    const raw = localStorage.getItem(USER_KEY)
    return raw ? (JSON.parse(raw) as User) : null
  } catch {
    return null
  }
}

// IN-488: dismissed "Send to N invitees" cards. A UI preference, not delivery
// state, so it lives beside USER_KEY in localStorage and is per machine.
function loadDismissedInviteeCards(): string[] {
  try {
    return parseDismissed(localStorage.getItem(DISMISSED_INVITEE_CARDS_KEY))
  } catch {
    return []
  }
}

const RESURFACED_INVITEE_CARD_LIMIT = 10

type View = ScreenId | 'recording' | 'voiceprint-admin'

// IN-129: interrupted-recording spill entries surfaced for recovery on launch.
type SpillEntry = Awaited<ReturnType<Window['api']['spillList']>>[number]
type RecoveryProblem = 'retry' | 'no-audio'
type RecoveryOutcome = { kind: 'uploaded' | RecoveryProblem } | { kind: 'saved'; item: RecordingRecoveryItem }

// Distinguishes spills orphaned by a previous run from any session started in
// this one — only pre-boot sessions are offered for recovery.
const APP_BOOT_MS = Date.now()

// IN-468: a device switch mid-recording splits system audio into segments;
// each is saved/uploaded with its timeline offset so the backend can stitch.
const systemSegmentFileName = (base: string, offsetMs: number): string =>
  offsetMs === 0 ? `${base}.system.webm` : `${base}.system.${offsetMs}.webm`

const systemSegmentManifestName = (base: string): string => `${base}.system.segments.json`

async function toSegmentUploads(segments: SystemSegment[]): Promise<SystemAudioSegmentUpload[]> {
  return Promise.all(
    segments.map(async (segment) => ({
      audioB64: await blobToBase64(segment.blob),
      mimeType: segment.blob.type || 'audio/webm',
      offsetMs: segment.offsetMs
    }))
  )
}

type InviteeAnswer = { approved: boolean; source: InviteeDecisionSource }

/** First answer wins (spec §4): the resolver is removed as it is used, so a
 *  toast click, a card click and main's timeout can never both act. */
function settleInviteeHold(
  holds: Map<string, (answer: InviteeAnswer) => void>,
  meetingId: string,
  answer: InviteeAnswer
): boolean {
  const resolve = holds.get(meetingId)
  if (!resolve) return false
  holds.delete(meetingId)
  resolve(answer)
  return true
}

type LiveRecordingSession = RecordingSession & { recordingKey: string }

function App(): JSX.Element {
  // FD-2265: with an IPC bridge, mn.user is only trusted after main confirms a
  // usable Microsoft sign-in (cold-start effect below). Starting from the
  // cached user skipped that check and let a stale identity outlive a cleared
  // token cache. Browser preview (no bridge) keeps the cached user.
  const hasAuthBridge = typeof window.api?.getAuthStatus === 'function'
  const [user, setUser] = useState<User | null>(() => (hasAuthBridge ? null : loadUser()))
  const [storageAdmin, setStorageAdmin] = useState(false)
  const [authChecked, setAuthChecked] = useState(!hasAuthBridge)
  const [currentPerson, setCurrentPerson] = useState<StaffMember | null>(null)
  const [enrolmentStatus, setEnrolmentStatus] = useState<EnrolmentStatus | null>(null)
  // IN-379/Slice 2 vocabulary spells this single-l "enrolment"; the file's
  // older Slice 1 identifiers (currentPerson aside, see enrollmentLoading,
  // EnrollmentModal, etc. below) keep the double-l "enrollment" spelling.
  // Same concept — grep for one and you will miss the other.
  const enrolmentEpochRef = useRef(0)
  const [enrollmentLoading, setEnrollmentLoading] = useState(false)
  // Bumping this re-runs the enrollment gate fetch (Try again after failure).
  const [enrollmentAttempt, setEnrollmentAttempt] = useState(0)
  // Why the gate could not resolve (FD-2265): sign-in, central store, or a
  // local load failure — each gets its own copy and recovery action.
  const [gateFailure, setGateFailure] = useState<Exclude<GateOutcome, { kind: 'ready' }> | null>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [signInError, setSignInError] = useState<string | null>(null)

  // IN-379 gate. Post-cutover (central_required) ONLY central enrolment passes —
  // local records are structurally invisible (spec §Cutover semantics).
  // Pre-cutover, backend enrolled_locally OR the session's own person record
  // passes: equivalent trust to Slice 1, and resilient to a cold-start
  // status fetched before the main process knows the account email.
  // status null covers ANY failed status call, not just an unreachable
  // backend (a thrown request, a transient single-route failure on the
  // first try, etc.) — falls back to Slice 1 behaviour. Two defence layers
  // guard the gate against that fallback firing when it shouldn't: the
  // server-side fail-closed catch in /people/me/enrolment-status (missing
  // identity header or a StorageApiError both answer false, never 500) and
  // the renderer retry loop below, which treats a person-ok-but-status-null
  // result as retryable rather than accepting it on the first try.
  const enrolmentSatisfied = enrolmentStatus
    ? (enrolmentStatus.central_required
        ? enrolmentStatus.centrally_enrolled
        : enrolmentStatus.enrolled_locally || currentPerson?.enrollment === 'enrolled')
    : currentPerson?.enrollment === 'enrolled'
  const [view, setView] = useState<View>('home')
  const [recording, setRecording] = useState<LiveRecordingSession | null>(null)
  const [extending, setExtending] = useState(false)
  const recordingRef = useRef<LiveRecordingSession | null>(null)
  const captureStartingRef = useRef<boolean | string>(false)
  const autoGraphMetadataRef = useRef<GraphMeetingMetadata | null>(null)
  const controlHandlersRef = useRef<{ pause: () => void; resume: () => void; stop: () => void }>({
    pause: () => {},
    resume: () => {},
    stop: () => {}
  })
  // Options for the NEXT stop run (join-trigger spec J4). Only the auto-stop
  // subscription writes it, and only when no stop is in flight; tray/manual
  // stops never touch it, so they always deliver. Reset to the default after
  // every completed stop, never on entry.
  const stopOptsRef = useRef<{ deliver: boolean }>({ deliver: true })
  const [captureStatus, setCaptureStatus] = useState<CaptureStatus | null>(null)
  // Mirror for mount-once subscriptions (the endpoint-change listener) so they
  // read current recording state instead of a stale closure.
  const captureStatusRef = useRef<CaptureStatus | null>(null)
  useEffect(() => {
    captureStatusRef.current = captureStatus
  }, [captureStatus])

  // v2.0.24 dry-run routing telemetry: log what active routing (v2.0.25) WOULD
  // do, without touching capture. Must never break recording — swallow errors.
  const logDryRun = useCallback(async (event: 'recording-start' | 'endpoint-change') => {
    try {
      if (typeof window.api?.getAudioEndpointSnapshot !== 'function') return
      const [snapshot, devices] = await Promise.all([
        window.api.getAudioEndpointSnapshot(),
        navigator.mediaDevices.enumerateDevices()
      ])
      const match = resolveDryRunMatch(snapshot, devices)
      // CaptureStatus carries no mic label yet; activeMic stays null in v2.0.24.
      window.api.debugLog('audio-routing dry-run', {
        line: formatDryRunLog(event, snapshot, match, null)
      })
    } catch {
      // Telemetry only.
    }
  }, [])

  // Resolve which mic device to record. With followCommunicationsMic on and a
  // device-role split present (Bluetooth/AirPods), captures the communications
  // endpoint Teams uses instead of the console default. Falls back to the saved
  // preference on any error — must never block a recording from starting.
  const resolveMicDeviceId = useCallback(async (): Promise<string> => {
    const prefs = loadPrefs()
    try {
      if (typeof window.api?.getAudioEndpointSnapshot !== 'function') return prefs.micDeviceId
      const [snapshot, devices] = await Promise.all([
        window.api.getAudioEndpointSnapshot(),
        navigator.mediaDevices.enumerateDevices()
      ])
      const choice = chooseMicDeviceId({
        enabled: prefs.followCommunicationsMic,
        explicitMicDeviceId: prefs.micDeviceId,
        snapshot,
        devices
      })
      window.api.debugLog('mic device choice', {
        deviceId: choice.deviceId || '(default)',
        reason: choice.reason
      })
      return choice.deviceId
    } catch {
      return prefs.micDeviceId
    }
  }, [])

  useEffect(() => {
    if (typeof window.api?.onAudioEndpointChanged !== 'function') return
    const unsubscribe = window.api.onAudioEndpointChanged(() => {
      if (captureStatusRef.current?.recording) void logDryRun('endpoint-change')
    })
    return unsubscribe
  }, [logDryRun])
  const [autoRecordingState, setAutoRecordingState] = useState<'idle' | 'recording' | 'processing'>('idle')
  const [postCaptureNotice, updatePostCaptureNotice] = useState<PostCaptureNotice>(null)
  const [captureNotices, setCaptureNotices] = useState<Record<string, NonNullable<PostCaptureNotice>>>({})
  const [inboxOpen, setInboxOpen] = useState(false)
  const [inviteeDialogId, setInviteeDialogId] = useState<string | null>(null)
  const [recoveryDialog, setRecoveryDialog] = useState<RecordingRecoveryItem | null>(null)
  const [recoveryProblem, setRecoveryProblem] = useState<RecoveryProblem | null>(null)
  const [recoveryPending, setRecoveryPending] = useState(false)
  const [startupRecoveryOpen, setStartupRecoveryOpen] = useState(false)
  const startupRecoveryChecked = useRef(new Set<string>())
  const [spillScanAccount, setSpillScanAccount] = useState<string | null>(null)
  const [savedScanAccount, setSavedScanAccount] = useState<string | null>(null)
  const [discardDialog, setDiscardDialog] = useState<RecordingRecoveryItem | null>(null)
  const [discardFailed, setDiscardFailed] = useState(false)
  const recoveryFlight = useRef<symbol | null>(null)
  const noAudioMeetingIds = useRef(new Set<string>())
  const account = user?.email.trim().toLowerCase() ?? null
  const accountRef = useRef(account)
  useEffect(() => { accountRef.current = account }, [account])
  const { rows: notificationHistory, record: recordEvent, markRead: markNotificationRead } = useNotificationHistory(account)
  const setPostCaptureNotice = useCallback((notice: NonNullable<PostCaptureNotice>) => {
    if (accountRef.current !== account || !account) return
    updatePostCaptureNotice(notice)
    setCaptureNotices((current) => ({ ...current, [notice.meetingId]: notice }))
    recordEvent(postCaptureNotification(notice, Date.now()))
  }, [account, recordEvent])
  const [blobDeliveryNotices, setBlobDeliveryNotices] = useState<
    Record<string, BlobDeliveryNotice>
  >({})
  const blobDeliveryEpochSequenceRef = useRef(0)
  const blobDeliveryHydrationSessionRef = useRef(0)
  const blobDeliveryEpochsRef = useRef(new Map<string, number>())
  const blobDeliveryTimersRef = useRef(new Map<string, number>())
  const [interrupted, setInterrupted] = useState<SpillEntry[]>([])
  // Saved captures whose upload never succeeded, resurfaced after restart
  // (25 Aug 2026). Gated on the backend's pending_audio record, never on
  // files alone — see the startup scan effect.
  const [unuploaded, setUnuploaded] = useState<
    { meetingId: string; title: string; savedAtUtc: string }[]
  >([])
  // IN-488: meetings whose delivery is held on the owner's answer.
  const inviteeHoldsRef = useRef(new Map<string, (answer: InviteeAnswer) => void>())
  // IN-488: "Send to N invitees" passes already running. A second click while
  // the first is in flight would race the backend's own state machine.
  const inviteeSendsRef = useRef(new Set<string>())
  const callLookupInFlightRef = useRef(new Set<string>())
  // IN-488: questions and send-later actions that survived a restart.
  const [inviteeCards, setInviteeCards] = useState<InviteeResurfacedCard[]>([])
  const { theme, setTheme } = useTheme()

  useEffect(() => {
    for (const card of inviteeCards) {
      recordEvent({
        id: `invitee:${card.meetingId}:${card.kind}`,
        title: card.title,
        message: card.kind === 'pending' ? 'Transcript ready. Review who should receive it.' :
          card.kind === 'send_later' ? 'Transcript available to send to invitees.' : 'Transcript delivery needs attention.',
        tone: 'info',
        occurredAt: Date.now()
      })
    }
    for (const notice of Object.values(blobDeliveryNotices)) {
      recordEvent({
        id: `storage:${notice.meetingId}:${notice.status}`,
        title: notice.title,
        message: notice.status === 'uploaded' ? 'Meeting record saved to secure storage.' :
          notice.status === 'failed' ? 'Secure storage upload failed.' : 'Saving to secure storage.',
        tone: notice.status === 'uploaded' ? 'success' : notice.status === 'failed' ? 'warning' : 'info',
        occurredAt: Date.now()
      })
    }
    for (const entry of interrupted) {
      recordEvent({
        id: `recovery:interrupted:${entry.key}`,
        title: entry.title,
        message: 'This recording was interrupted before transcription.',
        tone: 'warning',
        occurredAt: Date.now()
      })
    }
    for (const entry of unuploaded) {
      recordEvent({
        id: `recovery:unuploaded:${entry.meetingId}`,
        title: entry.title,
        message: 'This recording is saved locally and can be uploaded again.',
        tone: 'warning',
        occurredAt: Date.now()
      })
    }
  }, [inviteeCards, blobDeliveryNotices, interrupted, unuploaded, recordEvent])

  useEffect(() => {
    return () => {
      for (const timer of blobDeliveryTimersRef.current.values()) {
        window.clearTimeout(timer)
      }
      blobDeliveryTimersRef.current.clear()
      blobDeliveryEpochsRef.current.clear()
    }
  }, [])

  // On cold start, reconcile the cached mn.user with main's real Microsoft
  // sign-in. Signed in last session → skip the login screen and restore the
  // session so auto-record + delivery work without re-prompting. No usable
  // account (e.g. an undecryptable cache was cleared) → drop the stale user so
  // the login screen shows instead of a misleading gate failure (FD-2265).
  useEffect(() => {
    if (authChecked) return
    if (typeof window.api?.getAuthStatus !== 'function') {
      setAuthChecked(true)
      return
    }
    let cancelled = false
    window.api
      .getAuthStatus()
      .catch(() => null)
      .then((status) => {
        if (cancelled) return
        const decision = reconcileStartupUser(status, loadUser())
        if (decision.stored === 'clear') localStorage.removeItem(USER_KEY)
        if (decision.stored === 'write' && decision.user) {
          localStorage.setItem(USER_KEY, JSON.stringify(decision.user))
        }
        setUser(decision.user)
        setAuthChecked(true)
      })
    return () => {
      cancelled = true
    }
  }, [authChecked])

  useEffect(() => {
    let cancelled = false
    if (!user || typeof window.api?.getStorageAdminStatus !== 'function') {
      setStorageAdmin(false)
      return
    }
    void window.api
      .getStorageAdminStatus()
      .then((status) => {
        if (!cancelled) setStorageAdmin(status.isAdmin)
      })
      .catch(() => {
        if (!cancelled) setStorageAdmin(false)
      })
    return () => {
      cancelled = true
    }
  }, [user?.email])

  // Keep the latest recording session available to auto-stop callbacks.
  useEffect(() => {
    recordingRef.current = recording
  }, [recording])

  const applyScheduledEndUtc = useCallback((endTimeUtc: string): void => {
    setRecording((current) => {
      if (!current) return current
      const next = { ...current, scheduledEndUtc: endTimeUtc }
      // Pause/resume and auto-stop callbacks read the ref synchronously. Keep it
      // aligned with the rendered countdown instead of waiting for the effect.
      recordingRef.current = next
      return next
    })
  }, [])

  // Keep the main process informed so backend calls carry the audit actor.
  // Not before the cold-start auth check: user is null until then, and that
  // placeholder is not a real "no actor" (FD-2265).
  useEffect(() => {
    if (!authChecked) return
    if (typeof window.api?.setUser === 'function') window.api.setUser(user?.name ?? '')
  }, [user, authChecked])

  // IN-129: surface recordings interrupted by sleep/crash for recovery.
  useEffect(() => {
    if (!account) return
    let cancelled = false
    setSpillScanAccount(null)
    void (async () => {
      try {
        const entries = await window.api?.spillList?.() ?? []
        const orphans = entries.filter((e) => Date.parse(e.startedAtUtc) < APP_BOOT_MS)
        if (!cancelled) setInterrupted(orphans)
      } catch {
        // A failed scan is not evidence that a recording can be recovered.
      } finally {
        if (!cancelled) setSpillScanAccount(account)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [account])

  // Resurface saved captures whose upload never succeeded (25 Aug 2026): the
  // failed-upload retry notice dies with the session that showed it, but the
  // capture files and the backend's meeting record survive. The backend
  // record is the gate — only pending_audio meetings get a recovery item
  // (the upload route additionally 409s re-uploads to processed meetings, so
  // double-transcription is impossible even if this filter is ever wrong).
  // Sets whose meeting is already ready are redundant local copies: cleaned
  // up quietly, which also drains the fleet's historical leftovers over time.
  useEffect(() => {
    if (!account) return
    let cancelled = false
    setSavedScanAccount(null)
    void (async () => {
      try {
        const saved = await window.api?.listSavedRecordings?.() ?? []
        if (!saved.length || cancelled) return
        const meetings = await fetchMeetings()
        if (cancelled || !meetings) return
        const byId = new Map(meetings.map((meeting) => [meeting.id, meeting]))
        const cards: { meetingId: string; title: string; savedAtUtc: string }[] = []
        for (const entry of saved) {
          const meeting = byId.get(entry.meetingId)
          if (!meeting) continue
          if (meeting.pipelineStatus === 'pending_audio') {
            cards.push({
              meetingId: entry.meetingId,
              title: meeting.title,
              savedAtUtc: entry.savedAtUtc
            })
          } else if (meeting.pipelineStatus === 'ready') {
            void window.api.deleteSavedRecording(entry.meetingId)
          }
        }
        if (!cancelled && cards.length) setUnuploaded(cards)
      } catch {
        // Best-effort; the scan simply runs again on the next launch.
      } finally {
        if (!cancelled) setSavedScanAccount(account)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [account])

  // A failed upload can also leave a recoverable recording in the current
  // session. Require both a saved file and pending audio before advertising it.
  const failedUploadId = postCaptureNotice?.state === 'upload_failed' ? postCaptureNotice.meetingId : null
  useEffect(() => {
    if (!account || !failedUploadId || typeof window.api?.listSavedRecordings !== 'function') return
    let cancelled = false
    void (async () => {
      try {
        const files = await window.api.listSavedRecordings()
        const saved = files.find((file) => file.meetingId === failedUploadId)
        if (!saved || cancelled || accountRef.current !== account) return
        const review = await fetchMeetingReview(saved.meetingId)
        if (cancelled || accountRef.current !== account || review?.meeting.pipeline_status !== 'pending_audio' ||
            noAudioMeetingIds.current.has(saved.meetingId)) return
        const title = review.meeting.title
        setUnuploaded((list) => list.some((item) => item.meetingId === saved.meetingId) ? list : [...list, { ...saved, title }])
      } catch {
        // Leave unverified files to the existing recovery scan at next sign-in.
      }
    })()
    return () => { cancelled = true }
  }, [account, failedUploadId])

  // IN-488 (spec §3.4): a restart during the hold loses the renderer's watcher,
  // so nothing fires. On launch, meetings from the last 7 days that still owe
  // the owner a question, or that went to the owner only, come back as cards.
  // No toast and no timer here: the owner decides when they open the app.
  const signedInEmail = user?.email
  useEffect(() => {
    if (!signedInEmail) return
    let cancelled = false
    void (async () => {
      try {
        const meetings = await fetchMeetingDtos()
        if (cancelled || !meetings) return
        const dismissed = new Set(loadDismissedInviteeCards())
        const now = Date.now()
        const cards: InviteeResurfacedCard[] = []
        for (const meeting of meetings) {
          const kind = resurfaceKind(meeting, now, dismissed)
          // A meeting whose hold is live in this session already has its card.
          if (!kind || inviteeHoldsRef.current.has(meeting.id)) continue
          let cardKind = kind
          let candidates: InviteeCandidate[] = []
          // A `deliver` card asks nothing, so it needs neither the candidate
          // list nor the kill-switch filter: delivery runs under every mode.
          if (kind !== 'deliver') {
            const state = await fetchInvitees(meeting.id, signedInEmail)
            if (cancelled) return
            // prompt_enabled=false is the kill switch (or the attendees override):
            // no question and no send-later action may be offered.
            if (!state || !state.prompt_enabled || state.candidates.length === 0) {
              // A question with no valid answer must not be asked — but a
              // meeting that was never delivered must not be lost either.
              if (kind !== 'pending') continue
              cardKind = 'deliver'
            } else {
              candidates = state.candidates
            }
          }
          cards.push({
            meetingId: meeting.id,
            title: meeting.title,
            kind: cardKind,
            candidates,
            emailedAt: meeting.delivery_emailed_at ?? null,
            inviteeDeliveryStatus: meeting.invitee_delivery_status ?? 'not_started'
          })
          if (cards.length >= RESURFACED_INVITEE_CARD_LIMIT) break
        }
        // A recording that finished during the scan owns its meeting's card
        // already: never leave both a resurfaced card and the live hold up.
        if (!cancelled && cards.length) {
          setInviteeCards((list) =>
            [...list, ...cards].filter((card) => !inviteeHoldsRef.current.has(card.meetingId))
          )
        }
      } catch {
        // Best-effort; the scan simply runs again on the next launch.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [signedInEmail])

  // Mid-capture status changes (e.g. mic falls silent) must reach the UI live.
  useEffect(() => {
    capture.setStatusListener((status) => setCaptureStatus(status))
    return () => capture.setStatusListener(null)
  }, [])

  // Live audio levels for the input meter (IN-128).
  useEffect(() => {
    capture.setLevelListener((micLevel, loopbackLevel) =>
      setCaptureStatus((prev) =>
        prev ? { ...prev, micLevel, loopbackLevel } : prev
      )
    )
    return () => capture.setLevelListener(null)
  }, [])

  // OS toasts are shown silent; the renderer owns the Notetaker chime so the
  // bundled wav works in an unpackaged win32 app (IN-477). The window only
  // hides to the tray, so this listener stays alive while "closed".
  useEffect(() => {
    if (typeof window.api?.onNotificationChime !== 'function') return
    const chime = new Audio(notificationChimeUrl)
    return window.api.onNotificationChime(() => {
      chime.currentTime = 0
      void chime.play().catch(() => undefined)
    })
  }, [])

  // IN-488: a toast button, or main's timeout (the safe default), answers the hold.
  useEffect(() => {
    if (typeof window.api?.onInviteeDecision !== 'function') return
    return window.api.onInviteeDecision((decision) => {
      settleInviteeHold(inviteeHoldsRef.current, decision.meetingId, {
        approved: decision.approved,
        source: decision.source
      })
    })
  }, [])

  // Required staff voiceprint gate after Microsoft sign-in.
  useEffect(() => {
    let cancelled = false
    if (!user) {
      setCurrentPerson(null)
      setEnrolmentStatus(null)
      setGateFailure(null)
      setEnrollmentLoading(false)
      return
    }

    setEnrollmentLoading(true)
    setGateFailure(null)

    if (DEV_SKIP_ENROLMENT) {
      setCurrentPerson({
        id: user.email,
        name: user.name,
        role: 'Factor1 staff',
        tone: toneFor(user.name),
        enrollment: 'enrolled',
        modelVersion: null
      })
      setEnrolmentStatus({
        enrolled_locally: true,
        centrally_enrolled: false,
        central_required: false
      })
      setEnrollmentLoading(false)
      window.api?.debugLog?.('dev enrolment gate skipped', {})
      return
    }

    // At Windows-boot launch (IN-71) the packaged backend takes up to ~20s to
    // spawn and pass health checks, so a single fetch races it. Retry with
    // backoff (~50s total) before surfacing the failure; skip retries when
    // there is no IPC bridge at all (browser preview) since waiting cannot
    // help there. A lost Microsoft sign-in stops early (FD-2265).
    const retryDelaysMs =
      typeof window.api?.request === 'function' ? [1000, 2000, 3000, 5000, 5000, 5000, 10000, 10000, 10000] : []
    const run = async (): Promise<void> => {
      const outcome = await resolveEnrolmentGate({
        fetchPerson: () => ensureCurrentPerson(user.name, user.email),
        fetchStatus: fetchEnrolmentStatus,
        getAuthStatus:
          typeof window.api?.getAuthStatus === 'function' ? () => window.api.getAuthStatus() : undefined,
        delaysMs: retryDelaysMs,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        isCancelled: () => cancelled
      })
      if (!outcome || cancelled) return
      if (outcome.kind === 'ready') {
        setCurrentPerson(outcome.person)
        setEnrolmentStatus(outcome.status)
      } else {
        setCurrentPerson(null)
        setEnrolmentStatus(null)
        setGateFailure(outcome)
      }
      setEnrollmentLoading(false)
    }
    void run()

    return () => {
      cancelled = true
    }
  }, [user, enrollmentAttempt])

  // Reflect extends triggered from the tray menu or toast button (IN-124) in
  // the on-screen countdown.
  useEffect(() => {
    if (typeof window.api?.onRecordingEndExtended !== 'function') return
    return window.api.onRecordingEndExtended((data) => {
      if (data?.endTimeUtc) {
        applyScheduledEndUtc(data.endTimeUtc)
      }
    })
  }, [applyScheduledEndUtc])

  // Listen for auto-recording commands from the main process (IN-66).
  useEffect(() => {
    if (!user || !enrolmentSatisfied || typeof window.api?.onAutoStartRequest !== 'function') return

    // A start that never becomes a recording owns only the draft it just
    // created; remove that tidy-up candidate rather than leaving an empty one.
    const discardStartDraft = (meetingId: string | null | undefined): void => {
      if (meetingId) void deleteMeeting(meetingId).catch(() => undefined)
    }

    const unsubStart = window.api.onAutoStartRequest(async (data) => {
      if (recordingRef.current || captureStartingRef.current) {
        if (captureStartingRef.current !== data.attemptId) window.api.notifyRecordingStartFailed(data.attemptId)
        return
      }
      captureStartingRef.current = data.attemptId
      try {
        if (!await window.api.validateRecordingStart(data.attemptId)) return
        const graphMetadata = data.metadata ?? null
        const title = graphMetadata?.title?.trim() || 'Auto-recorded Teams meeting'
        const created = await createMeeting(title, graphMetadata?.joinWebUrl ?? null, 'online', graphMetadata, [], data.attemptId)
        const micDeviceId = await resolveMicDeviceId()
        if (!await window.api.validateRecordingStart(data.attemptId)) {
          discardStartDraft(created?.id)
          return
        }
        const status = await capture.start('online', micDeviceId, {
          title,
          meetingId: created?.id ?? null,
          graphMetadata
        })
        if (!status.recording) {
          // Tidy the draft even if stopping capture throws.
          discardStartDraft(created?.id)
          await capture.stop()
          window.api.notifyRecordingStartFailed(data.attemptId)
          return
        }
        const session: LiveRecordingSession = {
          meetingId: created?.id ?? null,
          recordingKey: data.idempotencyKey,
          title,
          source: 'online',
          startedAt: Date.now(),
          pausedAccum: 0,
          pausedAt: null,
          scheduledEndUtc: data.endTimeUtc || null
        }
        recordingRef.current = session
        autoGraphMetadataRef.current = graphMetadata
        if (!await window.api.notifyRecordingStarted(data.attemptId).catch(() => false)) {
          // Never save or upload audio acquired after the original call lost eligibility.
          try {
            await capture.stop()
            capture.discardCompletedSpill()
            discardStartDraft(created?.id)
          } finally {
            clearRecordingState()
          }
          return
        }
        if (recordingRef.current !== session || stopFlight.isRunning()) return
        setCaptureStatus(status)
        void logDryRun('recording-start')
        setRecording(session)
        setView('recording')
        setAutoRecordingState('recording')
      } catch {
        window.api.notifyRecordingStartFailed(data.attemptId)
      } finally {
        captureStartingRef.current = false
      }
    })

    // Shared tail of a COMPLETED stop (delivered or discarded): drop the
    // session and re-arm the stop option so the next stop delivers by default.
    const clearRecordingState = (): void => {
      recordingRef.current = null
      setRecording(null)
      autoGraphMetadataRef.current = null
      setCaptureStatus(null)
      setAutoRecordingState('idle')
      stopOptsRef.current = { deliver: true }
    }

    // Single-flight, self-re-arming stop (field incident 3 Aug: a manual
    // `stopping` flag was never reset on the success path, so after one
    // successful stop the auto-stop timer, tray Stop, and on-screen Stop were
    // all silently swallowed for the rest of the session).
    const finishActiveRecording = async (): Promise<void> => {
      // Read, don't reset: a coalesced request must not flip the option of the
      // run already in flight, and a failed run resets it in the catch below.
      const { deliver } = stopOptsRef.current
      const session = recordingRef.current
      if (!session) return
      let captureEnded = false
      let discarded = false
      try {
        setAutoRecordingState('processing')
        // Leave the active controls immediately. Capture finalization and upload
        // may take time, but the user should never be left on a dead recording
        // screen after auto-stop (or a manual Stop).
        setView('home')
        const meetingId = session.meetingId
        const graphMetadata = autoGraphMetadataRef.current
        const durationSeconds = Math.round(elapsedMs(session) / 1000)
        window.api.debugLog('recording stop requested', { meetingId, durationSeconds })
        const result = await capture.stop(elapsedMs(session))
        captureEnded = true
        window.api.notifyCaptureEnded(session.recordingKey)
        const systemSegments =
          result?.systemSegments ??
          (result?.systemBlob ? [{ blob: result.systemBlob, offsetMs: 0 }] : [])
        window.api.debugLog('capture stop resolved', {
          hasBlob: Boolean(result?.blob),
          size: result?.blob.size ?? 0,
          hasSystemBlob: Boolean(result?.systemBlob),
          systemSize: result?.systemBlob?.size ?? 0,
          systemSegments: systemSegments.length,
          segmentOffsetsMs: systemSegments.map((s) => s.offsetMs),
          durationSeconds
        })
        // covered by: scripts/verify-graph-fixtures.ts (main-side discard-ack
        // contract), spec section J4 in
        // docs/superpowers/specs/2026-08-18-join-triggered-recording-design.md,
        // and live check L4 in
        // docs/superpowers/plans/2026-08-18-join-triggered-recording.md. The
        // renderer harness never mounts App, so this branch is not unit-tested here.
        if (!deliver) {
          // Join-trigger false start (spec J4): the recording ended before the
          // meeting was really under way. Nothing is kept — no local save, no
          // upload, no email — and the empty backend meeting is removed so it
          // never shows as a Draft. Main re-arms the meeting only on this
          // confirmation, so we must report exactly what we did.
          window.api.debugLog('recording discarded as false start', { meetingId, durationSeconds })
          capture.discardCompletedSpill()
          discarded = true
          if (meetingId) {
            const deleted = await deleteMeeting(meetingId)
            if (!deleted) {
              window.api.debugLog('false-start meeting delete failed; empty draft may remain', { meetingId })
            }
          }
          clearRecordingState()
          window.api.notifyRecordingStopped({ recordingKey: session.recordingKey, discarded })
          return
        }
        if (result) {
          let savedLocally = false
          const name = `${meetingId ?? `auto-${Date.now()}`}.webm`
          const base = name.replace(/\.webm$/i, '')
          try {
            await window.api.saveRecording(name, await result.blob.arrayBuffer())
            for (const segment of systemSegments) {
              await window.api.saveRecording(
                systemSegmentFileName(base, segment.offsetMs),
                await segment.blob.arrayBuffer()
              )
            }
            if (systemSegments.length > 1) {
              // Manifest lets the retry-from-local path rebuild the timeline.
              const manifest = systemSegments.map((segment) => ({
                file: systemSegmentFileName(base, segment.offsetMs),
                offsetMs: segment.offsetMs
              }))
              const encoded = new TextEncoder().encode(JSON.stringify(manifest))
              await window.api.saveRecording(
                systemSegmentManifestName(base),
                encoded.buffer.slice(0, encoded.byteLength) as ArrayBuffer
              )
            }
            savedLocally = true
            capture.discardCompletedSpill()
          } catch {
            // Local save failed — still try upload.
          }
          if (meetingId) {
            window.api.debugLog('audio upload starting', {
              meetingId,
              size: result.blob.size,
              systemSize: result.systemBlob?.size ?? 0,
              systemSegments: systemSegments.length,
              durationSeconds
            })
            const uploadedMeeting = await uploadAudio(
              meetingId,
              await blobToBase64(result.blob),
              result.blob.type || 'audio/webm',
              durationSeconds,
              graphMetadata,
              systemSegments.length > 0 ? await toSegmentUploads(systemSegments) : null
            )
            window.api.debugLog('audio upload finished', {
              meetingId,
              ok: Boolean(uploadedMeeting),
              durationSeconds
            })
            if (uploadedMeeting && !savedLocally) capture.discardCompletedSpill()
            if (uploadedMeeting) {
              // The server owns the audio now — the saved capture set is
              // redundant, and removing it keeps the restart recovery scan
              // (and the disk) honest.
              void window.api.deleteSavedRecording?.(meetingId)
              watchProcessing(meetingId, session?.title ?? graphMetadata?.title ?? 'Recording')
            } else {
              setPostCaptureNotice({
                state: 'upload_failed',
                meetingId,
                title: session?.title ?? graphMetadata?.title ?? 'Recording',
                message: 'Recording saved locally, but upload failed. Retry once the backend is reachable.',
                // uploadAudio() returned null (unreachable backend/non-2xx) —
                // no DTO body to source a category from.
                errorCode: null
              })
            }
          }
        }
        clearRecordingState()
        window.api.notifyRecordingStopped({ recordingKey: session.recordingKey })
      } catch (err) {
        if (captureEnded) {
          // A finalization error must not put a stopped microphone back in recording state.
          window.api.debugLog('recording finalization failed after capture ended', { meetingId: session.meetingId })
          if (session.meetingId && !discarded) {
            setPostCaptureNotice({
              state: 'upload_failed',
              meetingId: session.meetingId,
              title: session.title,
              message: 'Recording stopped, but upload could not finish. Check for a saved recording before retrying.',
              errorCode: null
            })
          }
          clearRecordingState()
          window.api.notifyRecordingStopped({ recordingKey: session.recordingKey, discarded })
          return
        }
        // A failed stop must never leave a stale deliver:false for the next
        // (manual or auto) stop to pick up.
        stopOptsRef.current = { deliver: true }
        setAutoRecordingState(recordingRef.current ? 'recording' : 'idle')
        window.api.notifyRecordingStopFailed(err instanceof Error ? err.message : String(err))
      }
    }
    const stopFlight = createSingleFlight(finishActiveRecording, () => {
      // Never swallow a stop request invisibly — this log is the tell if a
      // stop ever hangs and later requests coalesce onto it.
      window.api.debugLog('recording stop ignored — a stop is already in progress')
    })

    const pauseActiveRecording = (): void => {
      const session = recordingRef.current
      if (stopFlight.isRunning() || !session || session.pausedAt !== null) return
      const pausedAt = Date.now()
      if (!capture.pause()) {
        window.api.debugLog('recording pause could not be confirmed; auto-stop watchdog remains armed')
        return
      }
      const next = { ...session, pausedAt }
      recordingRef.current = next
      setRecording(next)
      window.api.notifyRecordingPausedChanged(true)
    }

    const resumeActiveRecording = (): void => {
      const session = recordingRef.current
      if (stopFlight.isRunning() || !session || session.pausedAt === null) return
      capture.resume()
      const next = {
        ...session,
        pausedAccum: session.pausedAccum + (Date.now() - session.pausedAt),
        pausedAt: null
      }
      recordingRef.current = next
      setRecording(next)
      window.api.notifyRecordingPausedChanged(false)
    }

    const controls = {
      pause: pauseActiveRecording,
      resume: resumeActiveRecording,
      stop: () => void stopFlight.invoke()
    }
    controlHandlersRef.current = controls
    const unsubPromptedControl = window.api.onPromptedTeamsControl((data) => {
      const marker = autoGraphMetadataRef.current?.promptedTeamsCall
      if (!recordingRef.current || !marker || marker.nonce !== data.nonce) return
      if (data.action === 'pause') pauseActiveRecording()
      else resumeActiveRecording()
    })

    // Auto-stop carries `deliver` (spec J4). Set the option only when no stop
    // is in flight: if one is already running it delivers, and main will see
    // no `discarded` ack and keep the key completed (the safe direction).
    const unsubStop = window.api.onAutoStopRequest((data) => {
      if (!shouldHandleAutoStop(
        data.idempotencyKey,
        recordingRef.current?.recordingKey,
        autoGraphMetadataRef.current?.promptedTeamsCall?.nonce
      )) {
        window.api.debugLog('stale automatic stop ignored')
        return
      }
      if (stopFlight.isRunning()) {
        window.api.debugLog('auto-stop received while a stop is in flight; the running stop delivers', {
          deliver: data.deliver
        })
        return
      }
      stopOptsRef.current = { deliver: data.deliver !== false }
      void stopFlight.invoke()
    })
    const unsubTrayControl = window.api.onTrayRecordingControl((action) => {
      controls[action]()
    })
    let callEndListenerDisposed = false
    const unsubPromptedCallEnded =
      typeof window.api.onPromptedTeamsCallEnded === 'function'
        ? window.api.onPromptedTeamsCallEnded((data) => {
            if (callEndListenerDisposed || !user?.email) return
            // Persist first: a failed POST after tray Stop otherwise loses the
            // call interval forever, including across app restarts.
            queueCallEnd(localStorage, user.email, data)
            const persistEnd = async (meetingId: string): Promise<void> => {
              const stored = await recordPromptedCallEnded(meetingId, data.endedAtUtc)
              if (!callEndListenerDisposed) acknowledgeCallEnd(localStorage, user.email, data, stored)
            }
            const session = recordingRef.current
            const metadata = autoGraphMetadataRef.current
            if (session?.meetingId && metadata?.promptedTeamsCall?.nonce === data.nonce) {
              autoGraphMetadataRef.current = withPromptedCallEnded(metadata, data.nonce, data.endedAtUtc)
              void persistEnd(session.meetingId).catch(() => undefined)
              return
            }
            // Capture may already be stopped, or a different recording may
            // be active. Find only the durable original nonce; owner ACL is
            // rechecked by the observation route. Never stop this new capture.
            void (async () => {
              const meetings = await fetchMeetingDtos()
              if (callEndListenerDisposed || !meetings) return
              const originalId = findPromptedCallMeetingId(meetings, data.nonce)
              if (originalId) await persistEnd(originalId)
            })().catch(() => undefined)
          })
        : () => undefined

    if (typeof window.api.notifyRecordingReady === 'function') {
      window.api.notifyRecordingReady()
    }

    return () => {
      unsubStart()
      unsubStop()
      unsubPromptedControl()
      unsubTrayControl()
      callEndListenerDisposed = true
      unsubPromptedCallEnded()
      window.api.notifyRecordingNotReady?.()
      if (controlHandlersRef.current === controls) {
        controlHandlersRef.current = { pause: () => {}, resume: () => {}, stop: () => {} }
      }
    }
  }, [user, enrolmentSatisfied])

  useEffect(() => {
    const hydrationSession = ++blobDeliveryHydrationSessionRef.current
    let cancelled = false

    if (user) {
      void (async () => {
        try {
          const meetings = await fetchMeetings()
          if (
            cancelled ||
            blobDeliveryHydrationSessionRef.current !== hydrationSession ||
            !meetings
          ) {
            return
          }

          for (const meeting of meetings) {
            if (
              cancelled ||
              blobDeliveryHydrationSessionRef.current !== hydrationSession
            ) {
              return
            }
            if (
              meeting.pipelineStatus !== 'ready' ||
              (meeting.blobStatus !== 'pending' && meeting.blobStatus !== 'failed') ||
              blobDeliveryEpochsRef.current.has(meeting.id)
            ) {
              continue
            }

            const epoch = nextBlobDeliveryEpoch(meeting.id)
            const delivery: BlobDeliveryState = {
              blob_status: meeting.blobStatus,
              blob_error_message: meeting.blobErrorMessage,
              blob_error_code: meeting.blobErrorCode
            }
            if (meeting.blobStatus === 'pending') {
              watchBlobDelivery(meeting.id, meeting.title, delivery, epoch, false)
            } else {
              upsertBlobDeliveryNotice(
                blobDeliveryNotice(meeting.id, meeting.title, delivery, false)
              )
            }
          }
        } catch {
          // Hydration is best-effort. Never create sample or technical-error notices.
        }
      })()
    }

    return () => {
      cancelled = true
      if (blobDeliveryHydrationSessionRef.current === hydrationSession) {
        blobDeliveryHydrationSessionRef.current += 1
      }
    }
  }, [user?.email])

  // FD-97 delayed participant recovery. Persisted Meeting lookup fields are
  // authoritative; this timer is only a wake-up mechanism, so restart cannot
  // lose the retry window and duplicate calls are guarded locally and server-side.
  useEffect(() => {
    if (!signedInEmail) return
    let cancelled = false
    let running = false
    const recover = async (): Promise<void> => {
      await replayCallEndOutbox({
        storage: localStorage,
        account: signedInEmail,
        isCurrent: () => !cancelled,
        fetchMeetings: fetchMeetingDtos,
        recordEnded: recordPromptedCallEnded
      })
      if (cancelled) return
      const meetings = await fetchMeetingDtos()
      if (cancelled || !meetings) return
      const now = Date.now()
      for (const meeting of meetings) {
        const action = promptedCallRecoveryAction(meeting, now)
        if (!action || callLookupInFlightRef.current.has(meeting.id)) continue
        callLookupInFlightRef.current.add(meeting.id)
        try {
          const resolved = action === 'share' ? meeting : await resolveCallParticipants(meeting.id)
          if (cancelled || !resolved || resolved.call_lookup_status !== 'resolved') continue
          if (
            resolved.delivery_status !== 'emailed' ||
            resolved.invitee_delivery_status === 'sent'
          ) continue
          const invitees = await fetchInvitees(resolved.id, signedInEmail)
          if (cancelled || !invitees || !invitees.prompt_enabled || invitees.candidates.length === 0) continue
          if (invitees.decision === 'pending') {
            if (!inviteeHoldsRef.current.has(resolved.id)) {
              void deliverWithInviteeHold(
                resolved.id,
                resolved.title,
                signedInEmail,
                `Notes are ready. Email the transcript to ${invitees.candidates.length} invitees?`
              )
            }
          } else if (await resumeApprovedPromptedSharing(
            invitees,
            resolved.id,
            inviteeSendsRef.current,
            () => runDeliveryPass(resolved.id, resolved.title, signedInEmail, 'retry')
          )) {
            // Existing backend state routes this to invitees only, never recorder resend.
          } else if (canSendLater(invitees) && !loadDismissedInviteeCards().includes(resolved.id)) {
            setInviteeCards((cards) =>
              cards.some((card) => card.meetingId === resolved.id)
                ? cards
                : [
                    ...cards,
                    {
                      meetingId: resolved.id,
                      title: resolved.title,
                      kind: 'send_later',
                      candidates: invitees.candidates,
                      emailedAt: resolved.delivery_emailed_at ?? null,
                      inviteeDeliveryStatus: resolved.invitee_delivery_status ?? 'not_started'
                    }
                  ]
            )
          }
        } finally {
          callLookupInFlightRef.current.delete(meeting.id)
        }
      }
    }
    const tick = async (): Promise<void> => {
      if (cancelled || running) return
      running = true
      try { await recover() }
      catch { /* Best-effort recovery; durable state is retried next tick. */ }
      finally { running = false }
    }
    void tick()
    const timer = window.setInterval(() => void tick(), 60_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [signedInEmail])

  const interruptedMeetingIds = useMemo(() => new Set(interrupted.map((entry) => entry.meetingId)), [interrupted])
  const recoveryItems = useMemo<RecordingRecoveryItem[]>(() => [
    ...interrupted.map((entry) => ({ id: entry.key, title: entry.title, kind: 'interrupted' as const })),
    ...unuploaded.filter((entry) => !interruptedMeetingIds.has(entry.meetingId) && !noAudioMeetingIds.current.has(entry.meetingId)).map((entry) => ({
      id: entry.meetingId, title: entry.title, kind: 'saved' as const
    }))
  ], [interrupted, interruptedMeetingIds, unuploaded])
  const startupRecoveryCanShow = authChecked && !enrollmentLoading && !gateFailure && Boolean(currentPerson) &&
    enrolmentSatisfied && view === 'home' && !recording && autoRecordingState === 'idle' && !inviteeDialogId

  useEffect(() => {
    if (!account || startupRecoveryChecked.current.has(account) ||
        spillScanAccount !== account || savedScanAccount !== account) return
    if (!recoveryItems.length) {
      startupRecoveryChecked.current.add(account)
      return
    }
    if (!startupRecoveryCanShow || captureStartingRef.current || inboxOpen || recoveryDialog || recoveryPending) return
    startupRecoveryChecked.current.add(account)
    setStartupRecoveryOpen(true)
    if (recoveryItems.length === 1) setRecoveryDialog(recoveryItems[0])
  }, [account, spillScanAccount, savedScanAccount, recoveryItems, startupRecoveryCanShow, inboxOpen, recoveryDialog, recoveryPending])

  if (!authChecked) {
    return <BootScreen />
  }

  if (!user) {
    return (
      <LoginScreen
        onSignedIn={(u) => {
          localStorage.setItem(USER_KEY, JSON.stringify(u))
          setUser(u)
        }}
      />
    )
  }

  const startManualRecording = async (
    title: string,
    manualAttendees: ManualMeetingAttendee[],
    durationMinutes: number
  ): Promise<void> => {
    if (recordingRef.current || captureStartingRef.current) return
    captureStartingRef.current = true
    let attemptId: string | null = null
    try {
      attemptId = await window.api.beginManualRecording()
      if (attemptId) await startManualCapture(attemptId, title, manualAttendees, durationMinutes)
    } finally {
      if (attemptId) window.api.releaseManualRecordingStart(attemptId)
      captureStartingRef.current = false
    }
  }

  const startManualCapture = async (
    attemptId: string, title: string, manualAttendees: ManualMeetingAttendee[], durationMinutes: number
  ): Promise<void> => {
    const startedAt = Date.now()
    // IN-479: the chosen duration gives the ad-hoc recording a scheduled end,
    // arming main's auto-stop + 5-minute reminder and this screen's countdown
    // and Extend, exactly as for calendar meetings.
    const plannedEndUtc = new Date(startedAt + durationMinutes * 60_000).toISOString()
    const source = 'online' as const
    const created = await createMeeting(title, null, source, null, manualAttendees)
    const meetingId = created?.id ?? null
    const micDeviceId = await resolveMicDeviceId()
    if (!await window.api.validateManualRecordingStart(attemptId)) {
      if (created?.id) void deleteMeeting(created.id).catch(() => undefined)
      return
    }
    const status = await capture.start(source, micDeviceId, { title, meetingId, graphMetadata: null })
    if (!status.recording) {
      window.api.debugLog('manual recording could not start', { title, status })
      return
    }

    const manualKey = meetingId ?? `manual-${startedAt}`
    const registered = await window.api.notifyManualRecordingStarted(attemptId, {
      eventId: manualKey,
      idempotencyKey: manualKey,
      startTimeUtc: new Date(startedAt).toISOString(),
      endTimeUtc: plannedEndUtc,
      source: 'manual',
      title
    }).catch(() => false)
    if (!registered) {
      await capture.stop()
      capture.discardCompletedSpill()
      if (meetingId) void deleteMeeting(meetingId).catch(() => undefined)
      return
    }
    setCaptureStatus(status)
    void logDryRun('recording-start')
    autoGraphMetadataRef.current = null
    const session: LiveRecordingSession = {
      meetingId,
      recordingKey: manualKey,
      title,
      source,
      startedAt,
      pausedAccum: 0,
      pausedAt: null,
      scheduledEndUtc: plannedEndUtc
    }
    recordingRef.current = session
    setRecording(session)
    setAutoRecordingState('recording')
    setView('recording')
  }

  const navigate = (id: ScreenId): void => {
    setView(id)
  }

  const clearBlobDeliveryTimer = (meetingId: string): void => {
    const timer = blobDeliveryTimersRef.current.get(meetingId)
    if (timer !== undefined) window.clearTimeout(timer)
    blobDeliveryTimersRef.current.delete(meetingId)
  }

  const nextBlobDeliveryEpoch = (meetingId: string): number => {
    clearBlobDeliveryTimer(meetingId)
    const epoch = ++blobDeliveryEpochSequenceRef.current
    blobDeliveryEpochsRef.current.set(meetingId, epoch)
    return epoch
  }

  const blobDeliveryIsCurrent = (meetingId: string, epoch: number): boolean =>
    blobDeliveryEpochsRef.current.get(meetingId) === epoch

  const upsertBlobDeliveryNotice = (notice: BlobDeliveryNotice): void => {
    setBlobDeliveryNotices((current) => ({
      ...current,
      [notice.meetingId]: notice
    }))
  }

  const watchBlobDelivery = (
    meetingId: string,
    title: string,
    initialMeeting: BlobDeliveryState,
    epoch: number,
    retrying: boolean
  ): void => {
    const startedAt = Date.now()

    const applyAndSchedule = (meeting: BlobDeliveryState): void => {
      if (!blobDeliveryIsCurrent(meetingId, epoch)) return
      clearBlobDeliveryTimer(meetingId)

      const elapsedMs = Date.now() - startedAt
      upsertBlobDeliveryNotice(
        blobDeliveryNotice(
          meetingId,
          title,
          meeting,
          retrying,
          elapsedMs >= BLOB_DELIVERY_SLOW_POLL_AFTER_MS
            ? BLOB_DELIVERY_TAKING_LONGER
            : undefined
        )
      )
      if (meeting.blob_status !== 'pending') return

      const delayMs =
        elapsedMs < 120_000
          ? 2000
          : elapsedMs < BLOB_DELIVERY_SLOW_POLL_AFTER_MS
            ? 5000
            : 15_000
      const timer = window.setTimeout(() => {
        blobDeliveryTimersRef.current.delete(meetingId)
        if (!blobDeliveryIsCurrent(meetingId, epoch)) return

        void (async () => {
          let nextMeeting = meeting
          try {
            const review = await fetchMeetingReview(meetingId)
            if (!blobDeliveryIsCurrent(meetingId, epoch)) return
            if (review) nextMeeting = review.meeting
          } catch {
            // Poll through transient failures; never surface transport or provider details.
          }
          if (blobDeliveryIsCurrent(meetingId, epoch)) applyAndSchedule(nextMeeting)
        })()
      }, delayMs)
      blobDeliveryTimersRef.current.set(meetingId, timer)
    }

    applyAndSchedule(initialMeeting)
  }

  // The one delivery pass: SharePoint, then email, then the card. Shared by the
  // post-capture watcher, Retry email and "Send to N invitees" (IN-488). The
  // backend routes POST /email to a first send, a later invitee-only send or a
  // replay from its stored state; the card is derived from what comes back.
  const runDeliveryPass = async (
    meetingId: string,
    title: string,
    recorderEmail: string,
    attempt: 'first' | 'retry'
  ): Promise<void> => {
    const sharePointResult = await saveTranscriptToSharePoint(meetingId)
    const emailResult = await emailNotes(meetingId, null, recorderEmail)
    // IN-478: a failed email call may still have delivered (transport error or
    // backend restart mid-send). Re-check delivery state so the notice warns
    // "check your inbox" instead of inviting a blind resend.
    const afterFailure = emailResult ? null : (await fetchMeetingReview(meetingId))?.meeting
    const sharePointSaved = Boolean(sharePointResult?.sharepoint_web_url)
    // Whether to offer "Send to N invitees" is the backend's call, asked after
    // every successful pass so Retry and the restart cards get it right too.
    const invitees = emailResult && sharePointSaved ? await fetchInvitees(meetingId, recorderEmail) : null
    const sendLaterOffered = canSendLater(invitees)
    setPostCaptureNotice({
      meetingId,
      title,
      ...deliveryOutcomeNotice({
        attempt,
        emailRecipients: emailResult?.recipients ?? null,
        sentNow: emailResult?.sent_now ?? [],
        sharePointSaved,
        grantWarning: sharePointResult?.sharepoint_grant_warning,
        sendLaterOffered,
        deliveryStatus: afterFailure?.delivery_status,
        deliveryErrorMessage: afterFailure?.delivery_error_message,
        deliveryErrorCode: afterFailure?.delivery_error_code,
        inviteeDeliveryStatus: afterFailure?.invitee_delivery_status,
        inviteeErrorMessage: afterFailure?.invitee_error_message,
        inviteeErrorCode: afterFailure?.invitee_error_code
      }),
      invitees: sendLaterOffered ? invitees?.candidates : undefined
    })
  }

  // IN-488 (D3, D4): nothing is delivered until the owner answers. Both the
  // SharePoint save and the email are held, because the SharePoint grants ARE
  // the sharing; one decision then leads to one delivery pass.
  const deliverWithInviteeHold = async (
    meetingId: string,
    title: string,
    recorderEmail: string,
    notAskedMessage: string
  ): Promise<void> => {
    const state = await fetchInvitees(meetingId, recorderEmail)
    if (!account || accountRef.current !== account) return
    // Nobody to ask about, already answered, the kill switch, the attendees
    // override, or an older backend (404): deliver now. Without a stored
    // approval the backend sends to the organiser only.
    let emailingMessageText = notAskedMessage
    // onInviteeDecision is what resolves the hold: without it the toast's
    // buttons and main's timeout would never reach us and delivery would stall.
    if (
      shouldPrompt(state) &&
      state &&
      typeof window.api?.promptInvitees === 'function' &&
      typeof window.api?.onInviteeDecision === 'function'
    ) {
      const { candidates } = state
      // A restart card for this meeting would now be a second copy of the question.
      setInviteeCards((list) => list.filter((entry) => entry.meetingId !== meetingId))
      setPostCaptureNotice({
        state: 'awaiting_invitees',
        meetingId,
        title,
        message: inviteeQuestion(candidates),
        invitees: candidates
      })
      const presentation = inviteePromptPresentation(
        document.visibilityState === 'visible',
        document.hasFocus(),
        !recordingRef.current && !document.querySelector('dialog[open], [aria-modal="true"]')
      )
      const answer = await new Promise<InviteeAnswer>((resolve) => {
        inviteeHoldsRef.current.set(meetingId, resolve)
        if (presentation === 'in-app') setInviteeDialogId((current) => current ?? meetingId)
        window.api.promptInvitees({ meetingId, title, candidates, presentation })
      })
      if (accountRef.current !== account) return
      setInviteeDialogId((current) => current === meetingId ? null : current)
      window.api.debugLog?.('[invitee-prompt] answered', { meetingId, ...answer })

      // Recorded BEFORE delivery starts, on its own request, so every retry of
      // the pass runs with the same recipient list. If recording fails the pass
      // still runs: the backend then sends to the organiser only, and the ready
      // card offers "Send to N invitees".
      await postInviteeDecision(meetingId, answer.approved, answer.source)
      emailingMessageText = emailingMessage(answer.approved, candidates.length)
    }
    setPostCaptureNotice({ state: 'emailing', meetingId, title, message: emailingMessageText })
    await runDeliveryPass(meetingId, title, recorderEmail, 'first')
  }

  /** The pending card's buttons. Closing main's prompt first means its timeout
   *  cannot fire "declined" while the owner is looking at the card. */
  const answerInviteePrompt = (meetingId: string, approved: boolean): void => {
    window.api.closeInviteePrompt?.(meetingId)
    settleInviteeHold(inviteeHoldsRef.current, meetingId, { approved, source: 'app' })
  }

  /** "Send to N invitees": declined → approved, then the same delivery pass.
   *  The backend knows the organiser has their copy, so only invitees are
   *  emailed, and the SharePoint re-post overwrites the files and adds grants. */
  const sendToInvitees = async (meetingId: string, title: string, count: number): Promise<void> => {
    if (inviteeSendsRef.current.has(meetingId)) return
    inviteeSendsRef.current.add(meetingId)
    try {
      setPostCaptureNotice({
        state: 'emailing',
        meetingId,
        title,
        message: sendingLaterMessage(count)
      })
      const recorded = await postInviteeDecision(meetingId, true, 'app')
      if (!recorded) {
        // The decision request failed OR lost its response — including the 409
        // race where an approval is already stored. Either way the send may
        // have started, so Retry email, not "nothing was sent".
        setPostCaptureNotice({
          state: 'email_failed',
          meetingId,
          title,
          message:
            'Could not confirm the invitee send started. Use Retry email to send it; your own copy was already delivered.',
          errorCode: null
        })
        return
      }
      await runDeliveryPass(meetingId, title, user.email, 'retry')
    } finally {
      inviteeSendsRef.current.delete(meetingId)
    }
  }

  // Restart cards (IN-488). Each leaves the list at once and hands over to the
  // single post-capture notice, the same hand-off the unuploaded cards use.
  const takeInviteeCard = (meetingId: string): InviteeResurfacedCard | undefined => {
    const card = inviteeCards.find((entry) => entry.meetingId === meetingId)
    setInviteeCards((list) => list.filter((entry) => entry.meetingId !== meetingId))
    return card
  }

  const answerInviteeCard = async (meetingId: string, approved: boolean): Promise<void> => {
    const card = takeInviteeCard(meetingId)
    if (!card) return
    setPostCaptureNotice({
      state: 'emailing',
      meetingId,
      title: card.title,
      message: emailingMessage(approved, card.candidates.length)
    })
    await postInviteeDecision(meetingId, approved, 'app')
    await runDeliveryPass(meetingId, card.title, user.email, 'first')
  }

  const sendInviteeCard = (meetingId: string): void => {
    const card = takeInviteeCard(meetingId)
    if (card) void sendToInvitees(meetingId, card.title, card.candidates.length)
  }

  /** "Deliver now": the decision is already stored, so the pass simply runs.
   *  The backend sends per that decision and the current delivery mode. */
  const deliverInviteeCard = async (meetingId: string): Promise<void> => {
    const card = takeInviteeCard(meetingId)
    if (!card) return
    setPostCaptureNotice({
      state: 'emailing',
      meetingId,
      title: card.title,
      message: 'Saving to SharePoint and emailing transcript…'
    })
    await runDeliveryPass(meetingId, card.title, user.email, 'first')
  }

  const watchProcessing = (meetingId: string, title: string, isCurrent = () => true): void => {
    const blobDeliveryEpoch = nextBlobDeliveryEpoch(meetingId)
    setPostCaptureNotice({
      state: 'processing',
      meetingId,
      title,
      message: 'Recording uploaded. Processing transcript, summary, and action items…'
    })

    // Poll until the backend reports a terminal state. The window covers the
    // backend watchdog's own stall limit (provider timeout + buffer) so a
    // legitimately long meeting is never abandoned before the backend has
    // decided ready/failed. A genuine strand now surfaces as backend `failed`.
    const startedAt = Date.now()
    const pollWindowMs = 45 * 60 * 1000
    const poll = async (): Promise<void> => {
      if (!isCurrent()) return
      const elapsedMs = Date.now() - startedAt
      const review = await fetchMeetingReview(meetingId)
      if (!isCurrent()) return
      const status = review?.meeting.pipeline_status
      const stageMessage = review?.meeting.pipeline_stage_message
      if (status === 'ready' && review) {
        void watchBlobDelivery(
          meetingId,
          title,
          review.meeting,
          blobDeliveryEpoch,
          false
        )
        await deliverWithInviteeHold(
          meetingId,
          title,
          user.email,
          `Notes are ready: ${review.segments.length} transcript segments and ${review.action_items.length} action items. Saving to SharePoint and emailing transcript…`
        )
        return
      }
      if (status === 'failed') {
        setPostCaptureNotice({
          state: 'processing_failed',
          meetingId,
          title,
          message: 'Processing failed. The recording is saved and can be retried.',
          errorCode: review?.meeting.processing_error_code ?? null
        })
        return
      }
      if (elapsedMs < pollWindowMs) {
        if (stageMessage) {
          setPostCaptureNotice({
            state: 'processing',
            meetingId,
            title,
            message: stageMessage
          })
        }
        // Fine-grained early on, then ease off for long transcriptions.
        window.setTimeout(() => void poll(), elapsedMs < 120_000 ? 2000 : 5000)
        return
      }

      setPostCaptureNotice({
        state: 'processing_failed',
        meetingId,
        title,
        message: 'Processing status is taking longer than expected. The recording is saved; retry will check the backend and continue from the saved state.',
        // The backend's own status is still queued/processing — this is a
        // client-side give-up, not a classified backend failure.
        errorCode: null
      })
    }

    void poll()
  }

  const retryMeetingBlobDelivery = async (
    meetingId: string,
    title: string
  ): Promise<void> => {
    const epoch = nextBlobDeliveryEpoch(meetingId)
    upsertBlobDeliveryNotice({
      status: 'pending',
      meetingId,
      title,
      message: 'Saving meeting record to secure storage…',
      retrying: true
    })

    try {
      const meeting = await retryBlobDelivery(meetingId)
      if (!blobDeliveryIsCurrent(meetingId, epoch)) return
      if (meeting) {
        watchBlobDelivery(meetingId, title, meeting, epoch, true)
        return
      }
    } catch {
      // The error may contain implementation details; show only the fixed fallback.
    }

    if (blobDeliveryIsCurrent(meetingId, epoch)) {
      upsertBlobDeliveryNotice({
        status: 'failed',
        meetingId,
        title,
        message: BLOB_DELIVERY_FALLBACK,
        retrying: false,
        // The retry call itself threw or returned null (no DTO) — no code to source.
        errorCode: null
      })
    }
  }

  const retryTranscriptEmail = async (meetingId: string, title: string): Promise<void> => {
    let recorderEmail = user.email
    setPostCaptureNotice({
      state: 'emailing',
      meetingId,
      title,
      message: 'Connecting to Outlook…'
    })

    if (typeof window.api?.signIn === 'function') {
      const signedIn = await window.api.signIn()
      if (signedIn.ok && signedIn.name && signedIn.email) {
        const nextUser = { name: signedIn.name, email: signedIn.email }
        recorderEmail = signedIn.email
        localStorage.setItem(USER_KEY, JSON.stringify(nextUser))
        setUser(nextUser)
      } else {
        setPostCaptureNotice({
          state: 'email_failed',
          meetingId,
          title,
          message: signedIn.error || 'Outlook sign-in did not complete. Transcript email was not sent.',
          // Client-side MSAL sign-in failure — no backend DTO/classification
          // exists yet for this attempt (no delivery call was even made).
          errorCode: null
        })
        return
      }
    }

    setPostCaptureNotice({
      state: 'emailing',
      meetingId,
      title,
      message: 'Retrying SharePoint save and transcript email…'
    })
    await runDeliveryPass(meetingId, title, recorderEmail, 'retry')
  }

  const retrySavedUpload = async (meetingId: string, title: string, isCurrent: () => boolean): Promise<RecoveryOutcome> => {
    setPostCaptureNotice({
      state: 'processing',
      meetingId,
      title,
      message: 'Retrying upload from the saved local recording…'
    })

    const mic = await window.api.readRecording(`${meetingId}.webm`)
    if (!isCurrent()) return { kind: 'retry' }
    if (!mic.exists || !mic.data?.byteLength) {
      setPostCaptureNotice({
        state: 'upload_failed',
        meetingId,
        title,
        message: 'No saved audio was found. There is nothing to transcribe.',
        // Local-disk read failure — never reached the backend, no DTO.
        errorCode: null
      })
      return { kind: 'no-audio' }
    }

    // Segmented capture (IN-468): a manifest sidecar lists every system-audio
    // segment file with its timeline offset; fall back to the single legacy file.
    let systemSegments: SystemAudioSegmentUpload[] | null = null
    const manifest = await window.api.readRecording(systemSegmentManifestName(meetingId))
    if (manifest.exists && manifest.data) {
      try {
        const entries = JSON.parse(new TextDecoder().decode(manifest.data)) as {
          file: string
          offsetMs: number
        }[]
        const parts = await Promise.all(
          entries.map(async (entry) => {
            const segment = await window.api.readRecording(entry.file)
            if (!segment.exists || !segment.data) return null
            return {
              audioB64: await blobToBase64(
                new Blob([segment.data], { type: 'audio/webm;codecs=opus' })
              ),
              mimeType: 'audio/webm;codecs=opus',
              offsetMs: entry.offsetMs
            }
          })
        )
        const present = parts.filter((p): p is SystemAudioSegmentUpload => p !== null)
        if (present.length > 0) systemSegments = present
      } catch {
        // Unreadable manifest — fall back to the single legacy system file.
      }
    }
    if (!systemSegments) {
      const system = await window.api.readRecording(`${meetingId}.system.webm`)
      if (system.exists && system.data) {
        systemSegments = [
          {
            audioB64: await blobToBase64(
              new Blob([system.data], { type: 'audio/webm;codecs=opus' })
            ),
            mimeType: 'audio/webm;codecs=opus',
            offsetMs: 0
          }
        ]
      }
    }
    const audioB64 = await blobToBase64(new Blob([mic.data], { type: 'audio/webm;codecs=opus' }))
    if (!isCurrent()) return { kind: 'retry' }
    const uploaded = await uploadAudio(
      meetingId,
      audioB64,
      'audio/webm;codecs=opus',
      null,
      null,
      systemSegments
    )

    window.api.debugLog('retry saved upload finished', { meetingId, ok: Boolean(uploaded) })
    if (uploaded) {
      // The server has the audio, even if the session that started the upload ended.
      await window.api.deleteSavedRecording?.(meetingId).catch(() => { /* Keep the redundant local copy if cleanup fails. */ })
      if (isCurrent()) watchProcessing(meetingId, title, isCurrent)
      return { kind: 'uploaded' }
    }
    if (isCurrent()) {
      setPostCaptureNotice({
        state: 'upload_failed',
        meetingId,
        title,
        message: 'Upload still failed. The recording remains saved locally; retry once the backend is healthy.',
        // uploadAudio() returned null again — same as the initial attempt, no DTO.
        errorCode: null
      })
    }
    return { kind: 'retry' }
  }

  const retryProcessingStatus = async (meetingId: string, title: string): Promise<void> => {
    setPostCaptureNotice({
      state: 'processing',
      meetingId,
      title,
      message: 'Checking backend processing status…'
    })

    const review = await fetchMeetingReview(meetingId)
    if (review?.meeting.pipeline_status === 'ready') {
      const blobDeliveryEpoch = nextBlobDeliveryEpoch(meetingId)
      watchBlobDelivery(meetingId, title, review.meeting, blobDeliveryEpoch, false)
      await retryTranscriptEmail(meetingId, title)
      return
    }
    if (review?.meeting.pipeline_status === 'failed') {
      await retryPipeline(meetingId)
    }
    watchProcessing(meetingId, title)
  }

  const retryPostCapture = async (meetingId: string, title: string, state: NonNullable<PostCaptureNotice>['state']): Promise<void> => {
    if (state === 'upload_failed') {
      await submitRecordingRecovery('saved', meetingId, title)
    } else if (state === 'processing_failed') {
      await retryProcessingStatus(meetingId, title)
    } else {
      await retryTranscriptEmail(meetingId, title)
    }
  }

  // IN-129: upload a spilled (interrupted) recording through the normal pipeline.
  const recoverInterrupted = async (key: string, isCurrent: () => boolean): Promise<RecoveryOutcome> => {
    let entry = interrupted.find((e) => e.key === key)
    if (!entry) return { kind: 'retry' }
    try {
      const [mic, sys] = await Promise.all([
        window.api.spillRead(key, 'mic'),
        window.api.spillRead(key, 'sys')
      ])
      const micData = mic.exists && mic.data?.byteLength ? mic.data : null
      const sysData = sys.exists && sys.data?.byteLength ? sys.data : null
      const primary = micData ?? sysData
      if (!isCurrent()) return { kind: 'retry' }
      if (!primary) return { kind: 'no-audio' }

      const graphMetadata = (entry.graphMetadata as GraphMeetingMetadata | undefined) ?? null
      let meetingId = entry.meetingId
      if (!meetingId) {
        const created = await createMeeting(entry.title, null, entry.source, graphMetadata)
        meetingId = created?.id ?? null
      }
      if (!meetingId || !isCurrent()) return { kind: 'retry' }
      if (entry.meetingId !== meetingId) {
        const updated = { ...entry, meetingId }
        setInterrupted((list) => list.map((item) => item.key === key ? updated : item))
        entry = updated
      }

      const name = `${meetingId}.webm`
      let savedLocally = false
      try {
        await window.api.saveRecording(name, primary)
        if (micData && sysData) {
          await window.api.saveRecording(name.replace(/\.webm$/i, '.system.webm'), sysData)
        }
        savedLocally = true
      } catch {
        // Local save failed — still try upload; keep the spill as the only copy.
      }

      const durationSeconds =
        Math.round((Date.parse(entry.endedAtUtc) - Date.parse(entry.startedAtUtc)) / 1000) || null
      const mimeType = entry.mimeType || 'audio/webm'
      const audioB64 = await blobToBase64(new Blob([primary]))
      const system = micData && sysData
        ? [{ audioB64: await blobToBase64(new Blob([sysData])), mimeType, offsetMs: 0 }]
        : null
      if (!isCurrent()) return { kind: 'retry' }
      const uploaded = await uploadAudio(
        meetingId,
        audioB64,
        mimeType,
        durationSeconds,
        graphMetadata,
        system
      )
      if (uploaded) {
        await window.api.spillDiscard(key).catch(() => { /* The server has the audio. */ })
        if (isCurrent()) {
          setInterrupted((list) => list.filter((e) => e.key !== key))
          setUnuploaded((list) => list.filter((e) => e.meetingId !== meetingId))
          watchProcessing(meetingId, entry.title, isCurrent)
        }
        return { kind: 'uploaded' }
      }
      if (!isCurrent()) return { kind: 'retry' }
      setPostCaptureNotice({
        state: 'upload_failed',
        meetingId,
        title: entry.title,
        message: savedLocally
          ? 'Recovered recording saved locally, but upload failed. Retry once the backend is reachable.'
          : 'Upload failed. The recovered audio is kept; retry once the backend is reachable.',
        errorCode: null
      })
      if (savedLocally) {
        const saved = { meetingId, title: entry.title, savedAtUtc: entry.endedAtUtc }
        setUnuploaded((list) => list.some((item) => item.meetingId === meetingId) ? list : [saved, ...list])
        setInterrupted((list) => list.filter((e) => e.key !== key))
        await window.api.spillDiscard(key).catch(() => { /* The local saved recording has the audio. */ })
        return { kind: 'saved', item: { id: meetingId, kind: 'saved', title: entry.title } }
      }
      return { kind: 'retry' }
    } catch (err) {
      window.api.debugLog('interrupted recording recovery failed', {
        key,
        message: err instanceof Error ? err.message : String(err)
      })
      return { kind: 'retry' }
    }
  }

  const submitRecordingRecovery = async (kind: RecordingRecoveryItem['kind'], id: string, fallbackTitle?: string): Promise<void> => {
    if (recoveryFlight.current || !account || accountRef.current !== account) return
    const title = kind === 'saved'
      ? unuploaded.find((item) => item.meetingId === id)?.title ?? fallbackTitle
      : interrupted.find((item) => item.key === id)?.title
    if (title === undefined) return
    const epoch = enrolmentEpochRef.current
    const isCurrent = (): boolean => accountRef.current === account && enrolmentEpochRef.current === epoch
    const flight = Symbol()
    recoveryFlight.current = flight
    setRecoveryPending(true)
    setRecoveryProblem(null)
    let outcome: RecoveryOutcome = { kind: 'retry' }
    try {
      outcome = kind === 'saved' ? await retrySavedUpload(id, title, isCurrent) : await recoverInterrupted(id, isCurrent)
    } catch {
      if (kind === 'saved' && isCurrent()) setPostCaptureNotice({
        state: 'upload_failed', meetingId: id, title,
        message: 'Could not upload the saved recording.', errorCode: null
      })
    } finally {
      if (recoveryFlight.current === flight) {
        recoveryFlight.current = null
        if (isCurrent()) {
          setRecoveryPending(false)
          if (kind === 'saved' && (outcome.kind === 'uploaded' || outcome.kind === 'no-audio')) {
            setUnuploaded((list) => list.filter((item) => item.meetingId !== id))
          }
          if (outcome.kind === 'no-audio') {
            if (kind === 'interrupted') setInterrupted((list) => list.filter((item) => item.key !== id))
            else noAudioMeetingIds.current.add(id)
            setRecoveryProblem('no-audio')
            // Home or history can start recovery without an open confirmation.
            setRecoveryDialog({ kind, id, title })
          } else if (outcome.kind === 'saved') {
            const savedItem = outcome.item
            setRecoveryDialog((open) => open?.kind === kind && open.id === id ? savedItem : open)
            setRecoveryProblem('retry')
          } else if (outcome.kind === 'uploaded') {
            setRecoveryDialog(null)
          } else {
            setRecoveryProblem('retry')
          }
        }
      }
    }
  }

  const discardRecovery = async (item: RecordingRecoveryItem): Promise<void> => {
    if (recoveryFlight.current || !account || accountRef.current !== account ||
        !recoveryItems.some((entry) => entry.kind === item.kind && entry.id === item.id)) return
    const epoch = enrolmentEpochRef.current
    const isCurrent = (): boolean => accountRef.current === account && enrolmentEpochRef.current === epoch
    recoveryFlight.current = Symbol()
    setRecoveryPending(true)
    setDiscardFailed(false)
    try {
      if (item.kind === 'interrupted') await window.api.spillDiscard(item.id)
      else await window.api.deleteSavedRecording(item.id)
      if (!isCurrent()) return
      if (item.kind === 'interrupted') setInterrupted((list) => list.filter((entry) => entry.key !== item.id))
      else setUnuploaded((list) => list.filter((entry) => entry.meetingId !== item.id))
      setDiscardDialog(null)
    } catch {
      if (isCurrent()) setDiscardFailed(true)
    } finally {
      recoveryFlight.current = null
      if (isCurrent()) setRecoveryPending(false)
    }
  }

  const uploadRecording = async (
    title: string,
    file: File,
    manualAttendees: ManualMeetingAttendee[]
  ): Promise<void> => {
    const created = await createMeeting(title, null, 'upload', null, manualAttendees)
    if (!created) {
      console.warn('Upload needs the backend — start it and try again')
      return
    }
    const b64 = await blobToBase64(file)
    const duration = await audioDurationSeconds(file)
    const uploaded = await uploadAudio(created.id, b64, file.type || 'audio/webm', duration)
    if (!uploaded) console.warn('Audio upload failed — backend unreachable')
    if (uploaded) watchProcessing(created.id, title)
  }

  const signOut = (): void => {
    // Bump so any enrolment-status fetch already in flight (e.g. the
    // onEnrolled refetch below) can detect this logout and discard its
    // result instead of landing a stale status into the next session.
    enrolmentEpochRef.current += 1
    blobDeliveryHydrationSessionRef.current += 1
    for (const timer of blobDeliveryTimersRef.current.values()) {
      window.clearTimeout(timer)
    }
    blobDeliveryTimersRef.current.clear()
    blobDeliveryEpochsRef.current.clear()
    localStorage.removeItem(USER_KEY)
    setRecording(null)
    setCurrentPerson(null)
    setEnrolmentStatus(null)
    setGateFailure(null)
    setSignInError(null)
    setEnrollmentLoading(false)
    accountRef.current = null
    for (const [meetingId, resolve] of inviteeHoldsRef.current) {
      window.api.closeInviteePrompt?.(meetingId)
      // Release the waiting task. The account guard exits before recording a
      // decision, so the unanswered prompt can be recovered after sign-in.
      resolve({ approved: false, source: 'timeout' })
    }
    inviteeHoldsRef.current.clear()
    setInboxOpen(false)
    setInviteeDialogId(null)
    setRecoveryDialog(null)
    setRecoveryPending(false)
    setRecoveryProblem(null)
    setStartupRecoveryOpen(false)
    setDiscardDialog(null)
    setDiscardFailed(false)
    setSpillScanAccount(null)
    setSavedScanAccount(null)
    noAudioMeetingIds.current.clear()
    setInterrupted([])
    setUnuploaded([])
    updatePostCaptureNotice(null)
    setCaptureNotices({})
    setInviteeCards([])
    setBlobDeliveryNotices({})
    setStorageAdmin(false)
    setView('home')
    setUser(null)
    if (typeof window.api?.signOut === 'function') {
      window.api.signOut().catch(() => { /* clear is best-effort */ })
    }
  }

  // FD-2265 recovery: a real interactive Microsoft sign-in, then a fresh gate
  // evaluation — never a re-enrolment. Main resets its token-failure record on
  // success, so the re-run reads the new session.
  const signInAgain = async (): Promise<void> => {
    if (signingIn || typeof window.api?.signIn !== 'function') return
    setSigningIn(true)
    setSignInError(null)
    // signOut() bumps this epoch: a sign-in result that lands after the user
    // signed out is discarded, so Sign out always wins (FD-2265 review R-3).
    const epoch = enrolmentEpochRef.current
    try {
      // A sign-in that worked but still can't reach the voiceprint store keeps
      // the session and explains itself rather than re-showing the button.
      const result = await window.api.signIn()
      if (enrolmentEpochRef.current !== epoch) return
      const outcome = signInAgainOutcome(result)
      if (outcome.user) {
        localStorage.setItem(USER_KEY, JSON.stringify(outcome.user))
        setUser(outcome.user)
        setEnrollmentAttempt((n) => n + 1)
      }
      setSignInError(outcome.error)
    } catch (err) {
      setSignInError(err instanceof Error ? err.message : 'Microsoft sign-in failed. Try again.')
    } finally {
      setSigningIn(false)
    }
  }

  if (enrollmentLoading || gateFailure || !currentPerson || !enrolmentSatisfied) {
    const gateView: GateView = enrollmentLoading
      ? { kind: 'checking' }
      : gateFailure ?? (currentPerson ? { kind: 'not-enrolled' } : { kind: 'checking' })
    // The wizard is the whole screen while it is required: rendering it inline in
    // the frame means the window is exactly its height, with no gate card behind
    // it and no reserved dead space. The gate card returns if it is ever shown
    // without a wizard (e.g. the account cannot be loaded).
    if (currentPerson && !enrolmentSatisfied) {
      return (
        <div className="h-full bg-page">
          <AuthFrame>
            <EnrollmentModal
              person={currentPerson}
              required
              inline
              onClose={() => undefined}
            onEnrolled={(updated) => {
              setCurrentPerson(updated)
              setGateFailure(null)
              setView('home')
              // Optimistic: the enroll call itself 502s when central
              // registration fails, so a successful response here implies
              // it already succeeded — flip the gate immediately rather
              // than waiting on a round trip. The refetch below is just
              // confirmation.
              setEnrolmentStatus((s) => s && { ...s, centrally_enrolled: true })
              // Cancellation guard mirrors the main gate effect: capture the
              // epoch now so a logout that lands mid-flight (e.g. the user
              // signs out before this refetch resolves) can't apply a stale
              // status to the next session.
              const epoch = enrolmentEpochRef.current
                void fetchEnrolmentStatus().then((status) => {
                  if (enrolmentEpochRef.current !== epoch) return
                  setEnrolmentStatus(status)
                })
              }}
            />
          </AuthFrame>
        </div>
      )
    }

    return (
      <div className="relative h-full bg-page">
        <EnrolmentGateScreen
          view={gateView}
          onSignIn={() => void signInAgain()}
          onRetry={() => setEnrollmentAttempt((n) => n + 1)}
          onSignOut={signOut}
          signingIn={signingIn}
          signInError={signInError}
          onSetUpVoiceprint={() => setEnrollmentAttempt((n) => n + 1)}
        />
      </div>
    )
  }

  const finishingRecording = autoRecordingState === 'processing'
  const activePostCaptureNotice =
    postCaptureNotice &&
    (postCaptureNotice.state === 'processing' || postCaptureNotice.state === 'emailing')
      ? postCaptureNotice
      : null
  const shellRecordingState = finishingRecording
    ? 'processing'
    : recording
      ? 'recording'
      : autoRecordingState
  const shellStatusText = finishingRecording
    ? activePostCaptureNotice?.message ?? 'Processing recording'
    : recording
      ? recording.pausedAt !== null
        ? 'Recording paused'
        : 'Recording'
      : activePostCaptureNotice?.message ?? null
  const shellStatusDetail = finishingRecording
    ? activePostCaptureNotice?.title ?? recording?.title ?? null
    : !recording &&
        activePostCaptureNotice
      ? activePostCaptureNotice.title
      : null

  type InboxAction = { label: string; run: () => void }
  const actions = new Map<string, InboxAction>()
  const liveMessages = new Map<string, string>()
  const reviewInvitees = (meetingId: string): void => {
    setInboxOpen(false)
    setInviteeDialogId(meetingId)
  }
  for (const notice of Object.values(captureNotices)) {
    const id = postCaptureNotification(notice, 0).id
    liveMessages.set(id, notice.message)
    const { meetingId, title } = notice
    if (notice.state === 'awaiting_invitees') {
      actions.set(id, { label: 'Review invitees', run: () => reviewInvitees(meetingId) })
    } else if (notice.state === 'ready' && notice.invitees?.length) {
      const count = notice.invitees.length
      actions.set(id, { label: 'Send to invitees', run: () => void sendToInvitees(meetingId, title, count) })
    } else if (notice.state.endsWith('_failed') &&
               !(notice.state === 'upload_failed' && noAudioMeetingIds.current.has(meetingId))) {
      const label = notice.state === 'upload_failed' ? 'Retry upload' : notice.state === 'email_failed' ? 'Retry email' : 'Check status'
      actions.set(id, { label, run: () => void retryPostCapture(meetingId, title, notice.state) })
    }
  }
  for (const card of inviteeCards) {
    const [label, run] = card.kind === 'pending'
      ? ['Review invitees', () => reviewInvitees(card.meetingId)] as const
      : card.kind === 'send_later'
        ? ['Send to invitees', () => sendInviteeCard(card.meetingId)] as const
        : ['Deliver now', () => void deliverInviteeCard(card.meetingId)] as const
    actions.set(`invitee:${card.meetingId}:${card.kind}`, { label, run })
  }
  for (const notice of Object.values(blobDeliveryNotices)) {
    if (notice.status === 'failed') {
      actions.set(`storage:${notice.meetingId}:failed`, {
        label: 'Retry storage', run: () => void retryMeetingBlobDelivery(notice.meetingId, notice.title)
      })
    }
  }
  // Current disk-backed entries are actionable independently of read history.
  // Don't offer a second, unconfirmed retry for the same meeting in that history.
  for (const entry of unuploaded) actions.delete(`capture:${entry.meetingId}:upload_failed`)
  for (const id of interruptedMeetingIds) if (id) actions.delete(`capture:${id}:upload_failed`)
  const rows = notificationHistory.map((row: NotificationEvent) => ({
    ...row,
    message: liveMessages.get(row.id) ?? row.message,
    actionLabel: actions.get(row.id)?.label
  }))
  const notificationUnreadCount = rows.filter((row) => !row.read).length
  const livePrompt = inviteeDialogId ? captureNotices[inviteeDialogId] : undefined
  const recoveredPrompt = inviteeCards.find((card) => card.meetingId === inviteeDialogId && card.kind === 'pending')
  const prompt = livePrompt?.state === 'awaiting_invitees'
    ? { title: livePrompt.title, invitees: livePrompt.invitees ?? [], recovered: false }
    : recoveredPrompt ? { title: recoveredPrompt.title, invitees: recoveredPrompt.candidates, recovered: true } : null
  const activeRecovery = recoveryDialog && (recoveryPending || recoveryProblem === 'no-audio' || recoveryItems.some(
    (item) => item.kind === recoveryDialog.kind && item.id === recoveryDialog.id
  )) ? recoveryDialog : null
  const recoveryPickerVisible = startupRecoveryOpen && startupRecoveryCanShow && !activeRecovery && recoveryItems.length > 0
  const recoveryDialogVisible = (!startupRecoveryOpen || startupRecoveryCanShow) ? activeRecovery : null
  const reviewRecovery = (item: RecordingRecoveryItem): void => {
    if (account) startupRecoveryChecked.current.add(account)
    setRecoveryProblem(null)
    setRecoveryDialog(item)
  }
  const closeRecovery = (): void => {
    setRecoveryDialog(null)
    setStartupRecoveryOpen(false)
  }
  const respondToPrompt = (approved: boolean): void => {
    if (!inviteeDialogId || !prompt) return
    setInviteeDialogId(null)
    if (prompt.recovered) void answerInviteeCard(inviteeDialogId, approved)
    else answerInviteePrompt(inviteeDialogId, approved)
  }
  const openInbox = (): void => {
    setInviteeDialogId(null)
    closeRecovery()
    setInboxOpen(true)
  }

  return (
    <AppShell
      windowControlsInContent={view === 'home' || view === 'settings'}
      recordingState={shellRecordingState}
      statusText={shellStatusText}
      statusDetail={shellStatusDetail}
      recordingStartedAt={recording?.startedAt}
      recordingPausedAt={recording?.pausedAt}
      recordingPausedAccum={recording?.pausedAccum}
      onOpenRecording={
        recording && autoRecordingState !== 'processing' ? () => setView('recording') : null
      }
    >
      {view === 'recording' && recording && (
        <RecordingScreen
          session={recording}
          captureStatus={captureStatus}
          onPause={() => controlHandlersRef.current.pause()}
          onResume={() => controlHandlersRef.current.resume()}
          onStop={() => controlHandlersRef.current.stop()}
          saving={autoRecordingState === 'processing'}
          onExtend={
            recording.scheduledEndUtc && typeof window.api?.extendRecording === 'function'
              ? () => {
                  setExtending(true)
                  void window.api
                    .extendRecording()
                    .then((res) => {
                      if (res?.endTimeUtc) {
                        applyScheduledEndUtc(res.endTimeUtc)
                      }
                    })
                    .finally(() => setExtending(false))
                }
              : undefined
          }
          extending={extending}
        />
      )}
      {view === 'home' && (
        <HomeScreen
          onOpenSettings={() => navigate('settings')}
          userName={user?.name}
          onStartRecording={(title, attendees, durationMinutes) =>
            void startManualRecording(title, attendees, durationMinutes)
          }
          onUploadRecording={(title, file, attendees) =>
            void uploadRecording(title, file, attendees)
          }
          recordingState={shellRecordingState}
          onOpenNotifications={openInbox}
          notificationUnreadCount={notificationUnreadCount}
        />
      )}
      {view === 'settings' && (
        <SettingsScreen
          theme={theme}
          onSetTheme={setTheme}
          userName={user.name}
          onOpenNotifications={openInbox}
          notificationUnreadCount={notificationUnreadCount}
          userEmail={user.email}
          isStorageAdmin={storageAdmin}
          onOpenVoiceprintAdmin={() => setView('voiceprint-admin')}
          onSignOut={signOut}
          onClose={() => setView('home')}
        />
      )}
      {inboxOpen && !prompt && !activeRecovery && !recoveryPickerVisible && !discardDialog && (
        <NotificationInbox
          rows={rows}
          recoveryItems={recoveryItems}
          recoveryPending={recoveryPending}
          onReviewRecovery={reviewRecovery}
          onDiscardRecovery={(item) => {
            setDiscardFailed(false)
            setDiscardDialog(item)
          }}
          onClose={() => setInboxOpen(false)}
          onMarkAllRead={() => markNotificationRead()}
          onAction={(id) => {
            markNotificationRead(id)
            actions.get(id)?.run()
          }}
        />
      )}
      {recoveryPickerVisible && !prompt && (
        <RecordingRecoveryPicker items={recoveryItems} onReview={reviewRecovery} onClose={closeRecovery} />
      )}
      {recoveryDialogVisible && !prompt && (
        <RecordingRecoveryDialog
          item={recoveryDialogVisible}
          pending={recoveryPending}
          problem={recoveryProblem}
          onConfirm={() => void submitRecordingRecovery(recoveryDialogVisible.kind, recoveryDialogVisible.id)}
          onClose={closeRecovery}
        />
      )}
      {discardDialog && !prompt && (
        <DiscardRecordingDialog
          item={discardDialog}
          pending={recoveryPending}
          failed={discardFailed}
          onConfirm={() => void discardRecovery(discardDialog)}
          onClose={() => setDiscardDialog(null)}
        />
      )}
      {prompt && (
        <InviteeDecisionDialog
          title={prompt.title}
          inviteeNames={prompt.invitees.map((invitee) => invitee.name || invitee.email)}
          expires={!prompt.recovered}
          onApprove={() => respondToPrompt(true)}
          onDecline={() => respondToPrompt(false)}
          onClose={() => { setInviteeDialogId(null) }}
        />
      )}
      {view === 'voiceprint-admin' && storageAdmin && (
        <VoiceprintAdminScreen
          onBack={() => setView('settings')}
          onClose={() => setView('home')}
        />
      )}
    </AppShell>
  )
}

export default App
