import { randomUUID } from 'node:crypto'
import type { TeamsCallObservation } from '../shared/audio-endpoints'
export type { TeamsCallObservation } from '../shared/audio-endpoints'

/**
 * Pure state machine for the FD-97 unscheduled Teams-call prompt.
 *
 * Native observations are deliberately treated as hints: a prompt requires a
 * fresh calendar answer, a classified Teams call window, a stable connected
 * observation, and an explicit user action. `active: null` and observer
 * failures are unknown; neither is allowed to stop a recording.
 */

export interface TeamsCallCalendarDecision {
  eventId?: string
  isTeamsMeeting?: boolean
  title: string
  startUtc?: string
  endUtc?: string
  status: 'candidate' | 'excluded'
  reason: string
}

export interface PromptedTeamsCall {
  nonce: string
  title: string
  observedStartUtc: string
}

/** Recording effects must never target a new manual/calendar capture after
 * the consented call was stopped. Keep the guard shared by end and stop. */
export function isPromptedTeamsCallRecording(
  call: PromptedTeamsCall,
  recording: { trigger?: string; metadata?: unknown } | null | undefined
): boolean {
  if (!recording || recording.trigger !== 'prompt') return false
  const metadata = recording.metadata
  if (!metadata || typeof metadata !== 'object' || !('promptedTeamsCall' in metadata)) return false
  const marker = (metadata as { promptedTeamsCall?: unknown }).promptedTeamsCall
  return !!marker && typeof marker === 'object' && 'nonce' in marker && marker.nonce === call.nonce
}

type UncertaintyReason = 'observer_unavailable' | 'heartbeat_stale' | 'scan_unknown' | 'pre_join' |
  'pre_connection' | 'no_call_window' | 'ambiguous_call_windows' | 'call_title_changed' |
  'window_identity_lost' | 'audio_identity_lost' | 'continuation_expired'
type RecoveryBlocker = 'audio_inactive' | 'no_call_window' | 'ambiguous_call_windows' | 'call_title_changed' |
  'window_identity_lost' | 'audio_identity_lost'
export type TeamsCallDiagnostic =
  | { event: 'uncertainty'; reason: UncertaintyReason }
  | { event: 'continue'; reason: 'explicit_continue' | 'manual_resume' }
  | { event: 'recovery_blocked'; reason: RecoveryBlocker }
  | { event: 'recovered' | 'confirmed_hangup' }
  | { event: 'same_call_verified'; reason: 'title_changed' | 'audio_device_changed' }
  | { event: 'fallback_stop'; reason: 'pause_ack_timeout' | 'answer_timeout' | 'user_stop' | 'silence_timeout' }

export interface TeamsCallCoreActions {
  diagnostic?(event: TeamsCallDiagnostic): void
  showPrompt(call: PromptedTeamsCall): void
  closePrompt(): void
  /** Return false when the existing recording/capture gate refused the start. */
  start(call: PromptedTeamsCall): boolean
  observedEnd(call: PromptedTeamsCall, endedAtUtc: string): void
  pause(call: PromptedTeamsCall): void
  resume(call: PromptedTeamsCall): void
  showUncertainty(call: PromptedTeamsCall, decisionNonce: string): void
  closeUncertainty(): void
  stop(call: PromptedTeamsCall): void
}

export interface TeamsCallCoreTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface TeamsCallCoreOptions {
  enabled: boolean
  now: () => number
  isRecordingActive: () => boolean
  /** A late action must never control a replacement manual/scheduled capture. */
  isCurrentRecording: (call: PromptedTeamsCall) => boolean
  isRecordingPaused: () => boolean
  isReady: () => boolean
  actions: TeamsCallCoreActions
  timers?: TeamsCallCoreTimers
  promptDelayMs?: number
  promptLifetimeMs?: number
  falseObservationDebounceMs?: number
  uncertaintyTimeoutMs?: number
  pauseAckTimeoutMs?: number
  calendarStaleMs?: number
  /** The effectful runtime enables this; deterministic fixtures may omit it. */
  observationStaleMs?: number
  createNonce?: () => string
}

export interface TeamsCallCore {
  observe(observation: TeamsCallObservation): void
  setCalendar(decisions: readonly TeamsCallCalendarDecision[], observedAtMs?: number, fullSnapshot?: boolean): void
  observerUnavailable(): void
  onRecordingPaused(): void
  onRecordingResumed(): void
  onRecordingStopped(): void
  respondToUncertainty(decisionNonce: string, answer: 'stop' | 'continue'): boolean
  accept(nonce: string): boolean
  allowsPendingStart(nonce: string): boolean
  invalidate(): void
  dispose(): void
  getCurrentCall(): PromptedTeamsCall | null
  isPromptOpen(): boolean
}

/** ProgramData/bundled layers win over process env; default is off. */
export function readTeamsCallPromptEnabled(
  layers: Record<string, string | undefined>,
  env: Record<string, string | undefined>
): boolean {
  const raw = (layers.MN_TEAMS_CALL_PROMPT_ENABLED ?? env.MN_TEAMS_CALL_PROMPT_ENABLED ?? '')
    .trim()
    .toLocaleLowerCase()
  return raw === 'true'
}

interface TrackedCall extends PromptedTeamsCall {
  identity: { windowId: string; audioId: string } | null
  observedTitle: string
  accepted: boolean
  promptAttempted: boolean
  controlDetached: boolean
  /** True once this call lost its audio session at any point. A title that
   *  looks like a new connection is then treated as one. */
  sawSilence?: boolean
}

const DEFAULT_PROMPT_DELAY_MS = 5_000
const DEFAULT_PROMPT_LIFETIME_MS = 2 * 60_000
const DEFAULT_FALSE_DEBOUNCE_MS = 1_000
const DEFAULT_UNCERTAINTY_TIMEOUT_MS = 60_000
const DEFAULT_PAUSE_ACK_TIMEOUT_MS = 5_000
const DEFAULT_CALENDAR_STALE_MS = 10 * 60_000
/** A window closing this soon after audio loss dates the end of the call;
 *  later than this it only proves the window went away. */
const END_EVIDENCE_MAX_MS = 10_000
const SCHEDULED_WAIT_LEAD_MS = 10 * 60_000
const SCHEDULED_TAIL_MS = 5 * 60_000

const DEFAULT_TIMERS: TeamsCallCoreTimers = {
  setTimeout,
  clearTimeout
}

/**
 * Window titles are an intentionally conservative classifier. It excludes
 * known Teams shell surfaces and accepts a call-specific title or the common
 * `person | Microsoft Teams` call-window form. This is not a promise of
 * perfect meeting identification; the fresh-calendar gate remains the
 * fail-closed boundary when titles are ambiguous.
 */
function isPreConnectionTeamsWindow(title: string): boolean {
  return /\b(calling|incoming|outgoing|ringing|connecting)\b/i.test(title)
}

export function classifyTeamsCallWindow(windowTitles: readonly string[]): string | null {
  for (const raw of windowTitles) {
    const title = raw.trim()
    if (!title || isPreConnectionTeamsWindow(title)) continue
    const lower = title.toLocaleLowerCase()
    if (
      /^(microsoft teams|teams)$/.test(lower) ||
      /^(meeting compact view|sharing control bar)(?:\s*\||$)/.test(lower) ||
      /\b(chat|calendar|settings|options|activity|teams and channels|meeting details)\b/.test(lower)
    ) {
      continue
    }
    if (
      /\b(call|joined|meeting|with)\b/.test(lower) ||
      /\|\s*microsoft teams\s*$/i.test(title)
    ) {
      return title
    }
  }
  return null
}

function parseMs(value: string | undefined): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function safeAction(action: () => void): void {
  try {
    action()
  } catch {
    // A lost toast or IPC listener must not prevent the state machine from
    // closing a prompt or stopping an already-consented recording.
  }
}

export function createTeamsCallCore(options: TeamsCallCoreOptions): TeamsCallCore {
  const timers = options.timers ?? DEFAULT_TIMERS
  const promptDelayMs = options.promptDelayMs ?? DEFAULT_PROMPT_DELAY_MS
  const falseDebounceMs = options.falseObservationDebounceMs ?? DEFAULT_FALSE_DEBOUNCE_MS
  const calendarStaleMs = options.calendarStaleMs ?? DEFAULT_CALENDAR_STALE_MS

  let lastObservationGeneration = -1
  let observerHealthy = true
  let lastActive: boolean | null = null
  let lastPreJoin = false
  let current: TrackedCall | null = null
  let promptOpen = false
  let promptTimer: unknown = null
  let promptExpiryTimer: unknown = null
  let falseTimer: unknown = null
  let silenceSinceMs: number | null = null
  const createNonce = options.createNonce ?? (() => 'teams-call-' + randomUUID())
  let observationTimer: unknown = null
  let uncertaintyTimer: unknown = null
  let continuationTimer: unknown = null
  let recoverySinceMs: number | null = null
  let uncertain: { call: TrackedCall; decisionNonce: string; paused: boolean } | null = null
  let calendarAtMs: number | null = null
  let calendar: TeamsCallCalendarDecision[] = []

  const clearPromptTimer = (): void => {
    if (promptTimer === null) return
    timers.clearTimeout(promptTimer)
    promptTimer = null
  }

  const clearPromptExpiryTimer = (): void => {
    if (promptExpiryTimer === null) return
    timers.clearTimeout(promptExpiryTimer)
    promptExpiryTimer = null
  }

  const clearFalseTimer = (): void => {
    if (falseTimer === null) return
    timers.clearTimeout(falseTimer)
    falseTimer = null
  }

  const closePrompt = (): void => {
    clearPromptTimer()
    clearPromptExpiryTimer()
    if (!promptOpen) return
    promptOpen = false
    safeAction(() => options.actions.closePrompt())
  }

  const clearUncertaintyTimer = (): void => {
    if (uncertaintyTimer !== null) timers.clearTimeout(uncertaintyTimer)
    uncertaintyTimer = null
  }
  const clearContinuationTimer = (): void => {
    if (continuationTimer !== null) timers.clearTimeout(continuationTimer)
    continuationTimer = null
    recoverySinceMs = null
  }
  const closeUncertainty = (): void => {
    clearUncertaintyTimer()
    if (uncertain?.paused) safeAction(() => options.actions.closeUncertainty())
    uncertain = null
  }
  // Never infer a Teams call-end timestamp from uncertainty. This stops and
  // saves the original capture, but does not claim Graph participant evidence.
  const diagnostic = (event: TeamsCallDiagnostic): void => {
    safeAction(() => options.actions.diagnostic?.(event))
  }
  const recoveryBlockers = new Set<RecoveryBlocker>()
  const stopUncertain = (reason: Extract<TeamsCallDiagnostic, { event: 'fallback_stop' }>['reason']): void => {
    const call = uncertain?.call ?? current
    closeUncertainty()
    clearContinuationTimer()
    clearFalseTimer()
    current = null
    if (call && call.accepted && options.isCurrentRecording(call)) {
      diagnostic({ event: 'fallback_stop', reason })
      safeAction(() => options.actions.stop(call))
    }
  }
  const confirmPaused = (): void => {
    const episode = uncertain
    if (!episode || episode.paused || !options.isCurrentRecording(episode.call)) return
    clearUncertaintyTimer()
    episode.paused = true
    safeAction(() => options.actions.showUncertainty(episode.call, episode.decisionNonce))
    uncertaintyTimer = timers.setTimeout(() => {
      if (uncertain === episode) stopUncertain('answer_timeout')
    }, options.uncertaintyTimeoutMs ?? DEFAULT_UNCERTAINTY_TIMEOUT_MS)
  }
  const beginUncertainty = (reason: UncertaintyReason): void => {
    const call = current
    if (!call?.accepted || uncertain || continuationTimer !== null) return
    // Uncertainty owns the interval now; its own bounded timers apply.
    call.controlDetached = true
    recoverySinceMs = null
    clearFalseTimer()
    closePrompt()
    if (!options.isCurrentRecording(call)) return
    const episode = { call, decisionNonce: createNonce(), paused: false }
    uncertain = episode
    diagnostic({ event: 'uncertainty', reason })
    if (options.isRecordingPaused()) {
      confirmPaused()
    } else {
      safeAction(() => options.actions.pause(call))
      // If the pause IPC was lost, finalise rather than capture for hours.
      // The normal one-minute answer window starts only after pause ACK.
      uncertaintyTimer = timers.setTimeout(() => {
        if (uncertain === episode && !episode.paused) stopUncertain('pause_ack_timeout')
      }, options.pauseAckTimeoutMs ?? DEFAULT_PAUSE_ACK_TIMEOUT_MS)
    }
  }
  const continueUncertain = (requestResume: boolean): void => {
    const call = uncertain?.call
    if (!call || !options.isCurrentRecording(call)) return
    closeUncertainty()
    recoverySinceMs = null
    recoveryBlockers.clear()
    diagnostic({ event: 'continue', reason: requestResume ? 'explicit_continue' : 'manual_resume' })
    if (requestResume) safeAction(() => options.actions.resume(call))
    // Explicit Continue is a bounded extension, not indefinite consent to
    // capture without a trustworthy call identity. Ask again after a minute.
    continuationTimer = timers.setTimeout(() => {
      continuationTimer = null
      if (current === call && options.isCurrentRecording(call)) beginUncertainty('continuation_expired')
    }, options.uncertaintyTimeoutMs ?? DEFAULT_UNCERTAINTY_TIMEOUT_MS)
  }

  const calendarAllowsPrompt = (): boolean => {
    const now = options.now()
    if (calendarAtMs === null || now < calendarAtMs || now - calendarAtMs > calendarStaleMs) return false
    // Approved conservative policy: an overlapping Teams booking suppresses
    // suggestions even when its subject differs from the call-window title.
    const matches = calendar.filter((decision) => {
      if (decision.isTeamsMeeting === false) return false
      if (decision.reason === 'cancelled' || decision.reason === 'declined') return false
      const startMs = parseMs(decision.startUtc)
      const endMs = parseMs(decision.endUtc)
      if (startMs === null || endMs === null || endMs < startMs) return true
      return now >= startMs - SCHEDULED_WAIT_LEAD_MS && now <= endMs + SCHEDULED_TAIL_MS
    })
    // Two possible calendar events are not safe to classify as an unscheduled
    // call. We deliberately suppress rather than guess.
    return matches.length === 0
  }

  const finishCall = (): void => {
    const finished = current
    if (!finished) return
    const lostForMs = silenceSinceMs === null ? null : options.now() - silenceSinceMs
    silenceSinceMs = null
    clearFalseTimer()
    clearContinuationTimer()
    closeUncertainty()
    closePrompt()
    current = null
    if (!finished.accepted || finished.controlDetached) return
    if (lostForMs !== null && lostForMs > END_EVIDENCE_MAX_MS) {
      // Audio stopped long ago; the close no longer dates the end. Stop and
      // save without asserting a hang-up time for participant lookup.
      diagnostic({ event: 'fallback_stop', reason: 'silence_timeout' })
      safeAction(() => options.actions.stop(finished))
      return
    }
    diagnostic({ event: 'confirmed_hangup' })
    const endedAtUtc = new Date(options.now()).toISOString()
    safeAction(() => options.actions.observedEnd(finished, endedAtUtc))
    safeAction(() => options.actions.stop(finished))
  }

  const armFalseObservation = (): void => {
    if (!current || lastActive !== false || falseTimer !== null) return
    const tracked = current
    falseTimer = timers.setTimeout(() => {
      falseTimer = null
      if (current !== tracked || lastActive !== false) return
      finishCall()
    }, falseDebounceMs)
  }

  const schedulePrompt = (call: TrackedCall): void => {
    clearPromptTimer()
    promptTimer = timers.setTimeout(() => {
      promptTimer = null
      if (current !== call || promptOpen || !observerHealthy) return
      if (lastActive !== true || lastPreJoin || !options.isReady()) return
      if (options.isRecordingActive() || !calendarAllowsPrompt()) return
      call.promptAttempted = true
      promptOpen = true
      safeAction(() => options.actions.showPrompt(call))
      promptExpiryTimer = timers.setTimeout(() => {
        promptExpiryTimer = null
        closePrompt()
      }, options.promptLifetimeMs ?? DEFAULT_PROMPT_LIFETIME_MS)
    }, promptDelayMs)
  }

  const maybeSchedulePrompt = (call: TrackedCall): void => {
    if (
      current !== call ||
      call.accepted ||
      call.controlDetached ||
      call.promptAttempted ||
      promptOpen ||
      promptTimer !== null ||
      !options.enabled ||
      !observerHealthy ||
      lastActive !== true ||
      lastPreJoin ||
      !options.isReady() ||
      options.isRecordingActive() ||
      !calendarAllowsPrompt()
    ) return
    schedulePrompt(call)
  }

  const clearObservationTimer = (): void => {
    if (observationTimer === null) return
    timers.clearTimeout(observationTimer)
    observationTimer = null
  }

  const observerUnavailable = (reason: 'observer_unavailable' | 'heartbeat_stale' = 'observer_unavailable'): void => {
    silenceSinceMs = null
    clearObservationTimer()
    clearFalseTimer()
    recoverySinceMs = null
    closePrompt()
    observerHealthy = false
    if (current?.accepted) beginUncertainty(reason)
    lastActive = null
    lastPreJoin = false
    // A replacement observer cannot prove session continuity. Preserve the
    // consented interval but require an explicit Continue or a timed stop.
    lastObservationGeneration = -1
  }

  const observe = (observation: TeamsCallObservation): void => {
    if (observation.generation < lastObservationGeneration) return
    lastObservationGeneration = observation.generation
    clearObservationTimer()
    if (options.observationStaleMs !== undefined) {
      observationTimer = timers.setTimeout(() => {
        observationTimer = null
        observerUnavailable('heartbeat_stale')
      }, options.observationStaleMs)
    }
    observerHealthy = true
    lastActive = observation.active
    lastPreJoin = observation.preJoin
    // Remember any loss for the rest of this call, so returning audio cannot
    // silently inherit consent for what may be a replacement connection.
    if (observation.active !== true && current) current.sawSilence = true

    const evidence = observation.continuity
    // The consented call's identity is the native window ID, not its title. A
    // retitle can land on a word the shell classifier rejects (a meeting about
    // "Calendar Review", say), so an already-identified window stays a
    // candidate even when its new title looks like a Teams shell surface.
    const identityWindow = evidence && current?.identity
      ? evidence.windows.find(({ id }) => id === current?.identity?.windowId)
      : undefined
    const soleAudio = evidence?.audioIds.length === 1 ? evidence.audioIds[0] : undefined
    // A connection-style title always wins: it may be a replacement call
    // ringing in the same window, so nothing below may adopt its session.
    const connectionTitle = observation.windowTitles.some(isPreConnectionTeamsWindow)
    // A headset change replaces the capture session while audio stays up. A
    // hang-up always shows an inactive gap first, so a change with no observed
    // silence is a device swap, not a replacement call. Only a connected,
    // consented call in good standing may adopt it.
    if (current?.identity && identityWindow && observation.active === true &&
        current.accepted && !current.controlDetached && !uncertain &&
        !current.sawSilence && !connectionTitle &&
        soleAudio !== undefined && soleAudio !== current.identity.audioId) {
      current.identity.audioId = soleAudio
      diagnostic({ event: 'same_call_verified', reason: 'audio_device_changed' })
    }
    // Pre-connection words describe a connection still being established. Once
    // the original window and capture session are both identified, the call is
    // already connected, so a retitle containing such a word (or an unrelated
    // ringing window) must not pause it. A changed session is still caught by
    // the audio-identity guard below.
    // Skip the words only while that identity is demonstrably connected: with
    // audio gone, a "Calling ..." title may be a replacement call in the same
    // window, so that case still fails closed.
    const identityConnected = Boolean(identityWindow) && observation.active === true &&
      !current?.sawSilence && soleAudio === current?.identity?.audioId
    const preConnection = !identityConnected && connectionTitle
    const callWindowRemains = Boolean(identityWindow) ||
      classifyTeamsCallWindow(observation.windowTitles) !== null
    const windows = evidence?.windows.filter(({ title, id }) =>
      classifyTeamsCallWindow([title]) !== null || id === current?.identity?.windowId)
    const soleWindow = windows?.length === 1 ? windows[0] : undefined
    // An identified call is judged by its own window token, not by how many
    // call-like surfaces Team is showing: sharing the screen can add one, and
    // pausing there is the very fault this change set exists to remove.
    const identityBlocker: RecoveryBlocker | null = current?.identity
      ? (!identityWindow ? 'window_identity_lost' :
          soleAudio !== current.identity.audioId ? 'audio_identity_lost' : null)
      : null
    // Failed scans, pre-join and pre-connection evidence are true
    // uncertainties: once seen, nothing later may end the consented interval.
    if (observation.active === null || observation.preJoin || preConnection) {
      recoverySinceMs = null
      silenceSinceMs = null
      if (current?.accepted) beginUncertainty(observation.active === null ? 'scan_unknown' :
        observation.preJoin ? 'pre_join' : 'pre_connection')
      lastActive = null
      clearFalseTimer()
      closePrompt()
      return
    }
    // Continue authorizes recovery, never an automatic resume. Require the
    // original sole call candidate and active audio across fresh samples for
    // two seconds; auxiliary sharing surfaces are excluded by the classifier.
    // No evidence, a different call, or an unanswered pause remains bounded.
    if (current?.accepted && current.controlDetached) {
      const candidates = new Set(observation.windowTitles
        .map((candidate) => classifyTeamsCallWindow([candidate])?.trim().toLocaleLowerCase())
        .filter((candidate): candidate is string => Boolean(candidate)))
      const blocker: RecoveryBlocker | null = !observation.active ? 'audio_inactive' :
        current.identity ? identityBlocker : candidates.size === 0 ? 'no_call_window' : candidates.size > 1 ? 'ambiguous_call_windows' :
        !candidates.has(current.title.trim().toLocaleLowerCase()) ? 'call_title_changed' : null
      if (continuationTimer === null || uncertain || options.isRecordingPaused() ||
          !options.isReady() || !options.isCurrentRecording(current)) {
        recoverySinceMs = null
        return
      }
      if (blocker) {
        if (!recoveryBlockers.has(blocker)) {
          recoveryBlockers.add(blocker)
          diagnostic({ event: 'recovery_blocked', reason: blocker })
        }
        recoverySinceMs = null
        return
      }
      const now = options.now()
      if (recoverySinceMs === null) recoverySinceMs = now
      if (now - recoverySinceMs < 2_000) return
      current.controlDetached = false
      diagnostic({ event: 'recovered' })
      clearContinuationTimer()
    }
    // Audio inactivity while a call window remains is not hang-up yet — during
    // a device transition or mute the call is still up — but it is also not
    // continuity uncertainty: a live hang-up closes the audio session a beat
    // before Teams closes its call window (observed live 8 Oct 2026: ~1.5 s).
    // Hold the interval and wait. If the window clears while audio stays off,
    // the false-observation path below ends the call; if audio returns, the
    // call simply continues. Never detach on this transient alone.
    if (observation.active === false && callWindowRemains) {
      if (current?.accepted && current.identity && !identityWindow) {
        beginUncertainty('window_identity_lost')
      }
      clearFalseTimer()
      closePrompt()
      // Hold until the window actually clears. Live testing on 11 Dec 2026
      // showed Teams drops to the same idle audio state for a held call as
      // for one that ended, so a silence timer cannot tell them apart and
      // stopped live calls that were merely on hold. The window close stays
      // the hang-up signal.
      if (silenceSinceMs === null) silenceSinceMs = options.now()
      return
    }
    if (observation.active === false) {
      armFalseObservation()
      return
    }
    clearFalseTimer()
    silenceSinceMs = null

    if (evidence && !soleAudio && !current?.accepted) {
      clearPromptTimer()
      closePrompt()
      return
    }
    const titles = new Set(observation.windowTitles
      .map((candidate) => classifyTeamsCallWindow([candidate]))
      .filter((candidate): candidate is string => Boolean(candidate)))
    // While identified, only that window's title describes this call.
    const title = evidence
      ? (current?.identity ? identityWindow?.title ?? null : soleWindow?.title ?? null)
      : titles.size === 1 ? [...titles][0] : null
    if (!title) {
      if (current?.accepted) beginUncertainty(identityBlocker ??
        (windows && windows.length > 1 ? 'ambiguous_call_windows' :
          titles.size === 0 ? 'no_call_window' : 'ambiguous_call_windows'))
      if (current && !current.accepted) {
        clearPromptTimer()
        closePrompt()
      }
      return
    }
    if (current) {
      if (identityBlocker) {
        if (current.accepted && (identityBlocker === 'window_identity_lost' || identityBlocker === 'audio_identity_lost')) {
          beginUncertainty(identityBlocker)
        } else if (!current.accepted) current.controlDetached = true
        closePrompt()
        return
      }
      const changed = title.trim().toLocaleLowerCase() !== current.observedTitle.trim().toLocaleLowerCase()
      if (changed && current.accepted && current.identity) {
        // Only identical, unique native evidence permits a title mutation. Keep
        // the consented call's nonce and original metadata/title unchanged.
        current.observedTitle = title
        diagnostic({ event: 'same_call_verified', reason: 'title_changed' })
      } else if (changed) {
        if (current.accepted) beginUncertainty('call_title_changed')
        else current.controlDetached = true
        closePrompt()
      }
      // Readiness, recording state, and calendar freshness can change after
      // the first connected heartbeat. Re-evaluate without ever replaying a
      // prompt that was already shown for this connection.
      maybeSchedulePrompt(current)
      return
    }

    const call: TrackedCall = {
      nonce: createNonce(),
      title,
      observedTitle: title,
      identity: soleWindow && soleAudio ? { windowId: soleWindow.id, audioId: soleAudio } : null,
      sawSilence: false,
      observedStartUtc: new Date(options.now()).toISOString(),
      accepted: false,
      promptAttempted: false,
      controlDetached: false
    }
    current = call

    // A connection is consumed even when it is suppressed. This enforces one
    // prompt per connection and prevents a manual recording ending mid-call
    // from causing a late prompt for the same call.
    maybeSchedulePrompt(call)
  }

  return {
    observe,

    setCalendar(decisions, observedAtMs = options.now(), fullSnapshot = true): void {
      // An empty delta means unchanged, not an empty calendar. Never trust a
      // delta until a complete snapshot establishes this account's baseline.
      if (!fullSnapshot && calendarAtMs === null) return
      const key = (decision: TeamsCallCalendarDecision): string =>
        decision.eventId ?? JSON.stringify([decision.title, decision.startUtc])
      const merged = new Map<string, TeamsCallCalendarDecision>()
      if (!fullSnapshot) for (const decision of calendar) merged.set(key(decision), decision)
      for (const decision of decisions) merged.set(key(decision), { ...decision })
      calendar = [...merged.values()]
      calendarAtMs = observedAtMs
      // A fresh booking can arrive after the toast was shown. Suppression
      // must close that stale suggestion, not only reject its later click.
      if (!calendarAllowsPrompt()) closePrompt()
    },

    observerUnavailable,
    onRecordingPaused(): void { confirmPaused() },
    onRecordingResumed(): void {
      if (uncertain?.paused) continueUncertain(false)
    },
    onRecordingStopped(): void {
      if (!uncertain && continuationTimer === null) return
      closeUncertainty()
      clearContinuationTimer()
      if (current) current.controlDetached = true
    },
    respondToUncertainty(decisionNonce, answer): boolean {
      const episode = uncertain
      if (!episode?.paused || episode.decisionNonce !== decisionNonce ||
          !options.isCurrentRecording(episode.call)) return false
      if (answer === 'stop') stopUncertain('user_stop')
      else continueUncertain(true)
      return true
    },
    accept(nonce): boolean {
      const call = current
      if (!call || call.nonce !== nonce || !promptOpen) return false
      if (
        call.controlDetached ||
        !observerHealthy ||
        lastActive !== true ||
        lastPreJoin ||
        !options.isReady() ||
        options.isRecordingActive() ||
        !calendarAllowsPrompt()
      ) {
        closePrompt()
        return false
      }
      let started = false
      try {
        started = options.actions.start(call) === true
      } catch {
        started = false
      }
      if (!started) return false
      call.accepted = true
      closePrompt()
      return true
    },

    allowsPendingStart(nonce): boolean {
      return current?.nonce === nonce && current.accepted && !current.controlDetached &&
        observerHealthy && lastActive === true && !lastPreJoin && options.isReady() && calendarAllowsPrompt()
    },

    invalidate(): void {
      observerUnavailable()
      // A sign-out/reload must not erase the timeout for a still-running
      // prompted capture. The exact recording guard prevents affecting a
      // replacement session after an account change.
      if (!current?.accepted || !options.isCurrentRecording(current)) current = null
      calendar = []
      calendarAtMs = null
    },
    dispose(): void {
        clearObservationTimer()
      clearFalseTimer()
      clearContinuationTimer()
      closeUncertainty()
      closePrompt()
      current = null
    },

    getCurrentCall: () => (current ? { ...current } : null),
    isPromptOpen: () => promptOpen
  }
}
