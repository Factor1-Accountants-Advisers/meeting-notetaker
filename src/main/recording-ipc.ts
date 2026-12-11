import { randomUUID } from 'node:crypto'
import { BrowserWindow, Notification, powerSaveBlocker } from 'electron'
import { createRecordingStateMachine, type ActiveRecording, type RecordingStateMachine } from './recording-state'
import { logger } from './logger'
import type { ApiResponse } from '../preload/index'
import {
  ENDING_SOON_TOAST_LIFETIME_MS,
  TOAST_LIFETIME_MS,
  buildEndingSoonToastXml,
  buildRecordingPausedToastXml,
  buildRecordingStartedToastXml
} from './toast-xml'
import { armCallSignals, disarmCallSignals } from './call-signals'
import { decideFalseStart, type AutoStopReason } from './join-watch-core'

// IN-129: while recording, hold the system awake so an idle timeout can't
// sleep the machine mid-meeting. (Lid-close sleep is OS power policy and
// cannot be blocked from Electron — the chunk spill covers that case.)
let sleepBlockerId: number | null = null

function blockSleepWhileRecording(): void {
  if (sleepBlockerId !== null && powerSaveBlocker.isStarted(sleepBlockerId)) return
  try {
    sleepBlockerId = powerSaveBlocker.start('prevent-app-suspension')
    logger().info('[recording] sleep blocker started', { id: sleepBlockerId })
  } catch (err) {
    // powerSaveBlocker is undefined outside Electron (verify:graph harness).
    logger().warn('[recording] sleep blocker unavailable', {
      message: err instanceof Error ? err.message : String(err)
    })
  }
}

function unblockSleep(): void {
  if (sleepBlockerId === null) return
  try {
    if (powerSaveBlocker.isStarted(sleepBlockerId)) powerSaveBlocker.stop(sleepBlockerId)
    logger().info('[recording] sleep blocker stopped', { id: sleepBlockerId })
  } catch {
    // Same non-Electron guard as above.
  }
  sleepBlockerId = null
}

export function meetingTitleFrom(metadata: unknown): string | null {
  if (metadata && typeof metadata === 'object' && 'title' in metadata) {
    const title = (metadata as { title?: unknown }).title
    if (typeof title === 'string' && title.trim()) return title.trim()
  }
  return null
}

// "Recording started" toast handle + lifetime timer, module-level so every
// terminal transition (resetAutoStopState) can close it early — a toast that
// outlives its recording is noise.
let startedToastNotification: Notification | null = null
let startedToastTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Toast the user that auto-recording began (Jira IN-83; reworked with DA on
 * 19 Aug 2026). Every auto-triggered start — join, prompt, calendar — gets a
 * sticky reminder-scenario toast: it confirms the trigger fired and cues the
 * privacy reminder to tell the room. Closed after TOAST_LIFETIME_MS or when
 * the recording ends, whichever is first. Manual starts are not toasted.
 */
function notifyAutoRecordingStarted(recording: ActiveRecording): void {
  // Notification is undefined outside the Electron runtime (e.g. the
  // esbuild-bundled verify:graph harness runs under plain Node).
  if (!Notification?.isSupported?.()) return
  closeRecordingStartedToast()
  const title = meetingTitleFrom(recording.metadata)
  try {
    startedToastNotification =
      process.platform === 'win32'
        ? new Notification({ toastXml: buildRecordingStartedToastXml(title ?? '') })
        : // Silent: the renderer plays the Notetaker chime instead (IN-477).
          new Notification({
            title: 'Meeting Notetaker',
            body: title ? `Recording: ${title}` : 'Auto-recording started',
            silent: true
          })
    startedToastNotification.show()
    startedToastTimer = setTimeout(closeRecordingStartedToast, TOAST_LIFETIME_MS)
    logger().info('[recording] recording-started toast requested', {
      idempotencyKey: recording.idempotencyKey,
      trigger: recording.trigger
    })
    playNotificationChime()
  } catch (err) {
    startedToastNotification = null
    logger().warn('[recording] could not show auto-record notification', {
      message: err instanceof Error ? err.message : String(err)
    })
  }
}

/** Close the "Recording started" toast if showing. Safe when none is. */
function closeRecordingStartedToast(): void {
  if (startedToastTimer) {
    clearTimeout(startedToastTimer)
    startedToastTimer = null
  }
  const notification = startedToastNotification
  startedToastNotification = null
  try {
    notification?.close()
  } catch {
    // Already gone (dismissed by the user or by Windows) — nothing to do.
  }
}

/**
 * Cue the renderer to play the bundled notification chime (IN-477). OS toasts
 * are shown silent because toast XML cannot reference a bundled audio file in
 * an unpackaged win32 app; the renderer owns the wav asset instead. The main
 * window hides to the tray but is never destroyed, so the cue normally lands —
 * if the window is gone the toast still shows, only the chime is lost.
 */
export function playNotificationChime(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('notification:chime')
}

// Per-meeting call watches (Task 10): hooks into the calendar-driven watch
// registrar, injected by index.ts at startup — the same direction as the rest
// of this module's wiring (index.ts imports us, never the reverse). Until
// they are configured, arming falls back to register mode and disarm skips
// the bookkeeping — exactly the pre-registrar behaviour.
export interface CallWatchRegistrarHooks {
  /** `CallWatchRegistrar.hasActiveWatch` — attach-mode pick (spec E5). */
  hasActiveWatch: (joinUrlHash: string) => boolean
}

let registrarHooks: CallWatchRegistrarHooks | null = null

/** Called once from index.ts at startup, next to `configureCallSignals`.
 *  Passing `null` clears the hooks (test/teardown seam). */
export function configureCallWatchRegistrarHooks(hooks: CallWatchRegistrarHooks | null): void {
  registrarHooks = hooks
}

/** Join-watch hooks (spec J1/J4). `onRecordingDiscarded` fires after a false
 *  start was discarded so the meeting can re-arm; `onRecordingStarted` fires
 *  when the renderer acks ANY start (auto or manual) so the join watcher
 *  stops polling/prompting that meeting. Null when the join trigger is off. */
export interface JoinWatchHooks {
  onRecordingDiscarded?: (idempotencyKey: string) => void
  onRecordingStarted?: (idempotencyKey: string) => void
  /** An accepted auto-start never became a recording (renderer ack timed
   *  out, or the renderer errored before acking) — the watcher must re-arm
   *  instead of believing a recording is under way. */
  onRecordingStartFailed?: (idempotencyKey: string) => void
}

let joinWatchHooks: JoinWatchHooks | null = null

/** Same handover direction as `configureCallWatchRegistrarHooks`: set once
 *  from index.ts at startup; `null` clears (test/teardown seam). */
export function configureJoinWatchHooks(hooks: JoinWatchHooks | null): void {
  joinWatchHooks = hooks
}

/** Fire a join-watch hook without letting it break the recording lifecycle
 *  — the hooks are advisory (they only steer the watcher), never load-bearing. */
function notifyJoinWatch(hook: keyof JoinWatchHooks, idempotencyKey: string): void {
  try {
    joinWatchHooks?.[hook]?.(idempotencyKey)
  } catch (err) {
    logger().warn('[recording] join-watch hook failed', {
      hook,
      idempotencyKey,
      message: err instanceof Error ? err.message : String(err)
    })
  }
}

/** Key of the recording we asked the renderer to discard (J4 false start).
 *  A cross-check only: the renderer's own `discarded` report decides the
 *  re-arm (see handleRendererRecordingStopped). Cleared on every terminal
 *  path so a stale value can never confuse a later recording. */
let pendingDiscardKey: string | null = null
let captureAwaitingFinalization: ActiveRecording | null = null

let mainWindow: BrowserWindow | null = null
let recordingSM: RecordingStateMachine | null = null
let autoStopTimer: ReturnType<typeof setTimeout> | null = null
let autoStopReminderTimer: ReturnType<typeof setTimeout> | null = null
let reminderNotifiedForEndMs: number | null = null
let autoStopEndMs: number | null = null
let autoStartAckTimer: ReturnType<typeof setTimeout> | null = null
// The renderer may spend up to 30 s on the draft POST before it even opens
// media, so the ACK budget has to cover that whole startup, not just delivery.
let autoStartAckTimeoutMs = 60_000
const DEFAULT_AUTO_STOP_RETRY_MS = 3_000
let autoStopRetryMs = DEFAULT_AUTO_STOP_RETRY_MS
let autoStopRetryTimer: ReturnType<typeof setTimeout> | null = null
let pendingAutoStop: { key: string; payload: { eventId: string; idempotencyKey: string; deliver: boolean } } | null = null
// The meeting key is stable; an attempt ID is issued for one dispatch only.
let pendingAutoStart: (ActiveRecording & { attemptId?: string; claimed?: boolean; draftCacheKey?: string }) | null = null
const startupDrafts = new Map<string, { response: Promise<ApiResponse>; expiresAt: number }>()
let manualStartAttempt: string | null = null
const interruptedAutoStartKeys = new Set<string>()
let rendererRecordingReady = false
// Renderer-owned pause state mirrored for the active tray label (IN-120).
let recordingPaused = false

export function isRecordingPaused(): boolean {
  return recordingPaused
}

// IN-469: read-only view of the auto-start handoff for the update gate — an
// auto-start handed to the renderer (unacked or active) must block installs.
export function hasPendingAutoStart(): boolean {
  return pendingAutoStart !== null
}

export function setRecordingPaused(paused: boolean): void {
  recordingPaused = paused
}

/** Forward a tray command to the renderer that owns media capture. */
export function sendTrayRecordingControl(action: 'pause' | 'resume' | 'stop'): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    logger().warn('[recording] cannot send tray control: no main window', { action })
    return
  }
  logger().info('[recording] tray recording control', { action })
  mainWindow.webContents.send('recording:tray-control', { action })
}

// IN-117: manual recording extension.
const EXTEND_INCREMENT_MS = 10 * 60_000
const END_REMINDER_LEAD_MS = 5 * 60_000

export type EndReminderPlan =
  | { kind: 'scheduled'; delayMs: number }
  | { kind: 'immediate' }
  | { kind: 'skip'; reason: 'ended' | 'invalid_end' }

/** Determine how the one-time ending reminder should be delivered. */
export function getEndReminderPlan(endMs: number, nowMs: number = Date.now()): EndReminderPlan {
  if (!Number.isFinite(endMs)) return { kind: 'skip', reason: 'invalid_end' }
  const remainingMs = endMs - nowMs
  if (remainingMs <= 0) return { kind: 'skip', reason: 'ended' }
  if (remainingMs <= END_REMINDER_LEAD_MS) return { kind: 'immediate' }
  return { kind: 'scheduled', delayMs: remainingMs - END_REMINDER_LEAD_MS }
}

export function getRecordingStateMachine(): RecordingStateMachine {
  if (!recordingSM) recordingSM = createRecordingStateMachine()
  return recordingSM
}

export function setMainWindow(window: BrowserWindow | null): void {
  mainWindow = window
  if (!window) rendererRecordingReady = false
}

export function setAutoStartAckTimeoutMsForTest(timeoutMs: number): void {
  autoStartAckTimeoutMs = timeoutMs
}

export function setAutoStopRetryMsForTest(timeoutMs: number): void {
  autoStopRetryMs = timeoutMs
}

function clearAutoStopRetry(): void {
  if (autoStopRetryTimer) clearTimeout(autoStopRetryTimer)
  autoStopRetryTimer = null
  pendingAutoStop = null
}

function dispatchPendingAutoStop(): void {
  const pending = pendingAutoStop
  if (!pending || !mainWindow || mainWindow.isDestroyed() || !rendererRecordingReady) return
  if (getRecordingStateMachine().getActiveRecording()?.idempotencyKey !== pending.key) return
  try {
    mainWindow.webContents.send('recording:auto-stop-request', pending.payload)
  } catch (error) {
    // Keep the original stop and delivery decision armed until a real ACK.
    logger().warn('[recording] automatic stop could not reach renderer; retry remains armed', {
      message: error instanceof Error ? error.message : String(error)
    })
  }
}

function retryAutoStop(): void {
  const pending = pendingAutoStop
  if (!pending) return
  if (getRecordingStateMachine().getActiveRecording()?.idempotencyKey !== pending.key) {
    clearAutoStopRetry()
    return
  }
  logger().warn('[recording] automatic stop unacknowledged; retrying same recording', {
    idempotencyKey: pending.key
  })
  dispatchPendingAutoStop()
  autoStopRetryTimer = setTimeout(retryAutoStop, autoStopRetryMs)
}

function awaitAutoStop(key: string, payload: { eventId: string; idempotencyKey: string; deliver: boolean }): void {
  clearAutoStopRetry()
  pendingAutoStop = { key, payload }
  autoStopRetryTimer = setTimeout(retryAutoStop, autoStopRetryMs)
}

/**
 * Hand an auto-start to the renderer. Returns `true` when the request was
 * accepted (queued for a not-yet-ready renderer, or sent), `false` on any
 * refusal — the join watcher (spec J1) must stay armed and keep polling on a
 * refusal rather than believe a recording began.
 */
export function sendAutoStartRequest(recording: ActiveRecording): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) {
    logger().warn('[recording] cannot send auto-start: no main window')
    return false
  }

  const sm = getRecordingStateMachine()
  if (pendingAutoStart) {
    logger().info('[recording] auto-start skipped', {
      reason: 'pending auto-start awaiting renderer ack',
      recordingKey: recording.idempotencyKey,
      pendingKey: pendingAutoStart.idempotencyKey
    })
    return false
  }
  if (interruptedAutoStartKeys.has(recording.idempotencyKey)) return false
  if (!sm.canStartAutoRecording(recording.idempotencyKey)) {
    logger().info('[recording] auto-start skipped', {
      reason: 'state machine rejected',
      recordingKey: recording.idempotencyKey
    })
    return false
  }

  pendingAutoStart = { ...recording, source: 'auto' }
  if (!rendererRecordingReady) {
    logger().info('[recording] auto-start pending until renderer is ready', {
      eventId: recording.eventId,
      idempotencyKey: recording.idempotencyKey
    })
    return true
  }
  return sendPendingAutoStart()
}

/**
 * Ask the renderer to stop the active recording. `reason` is why we are
 * stopping (the call-signal machine's `stop(reason)`, the scheduled-end
 * timer's `scheduled_end`, or `manual`); it feeds the J4 false-start rule,
 * which alone decides `deliver`. A discard (`deliver: false`) is remembered
 * in `pendingDiscardKey` so the renderer's stop confirmation can re-arm the
 * meeting instead of blocking the key as completed.
 */
export function sendAutoStopRequest(opts: { reason: AutoStopReason } = { reason: 'scheduled_end' }): void {
  const sm = getRecordingStateMachine()
  const active = sm.getActiveRecording()
  if (!active) {
    logger().info('[recording] auto-stop skipped: no active recording')
    return
  }
  resetAutoStopState()

  const decision = decideFalseStart({
    trigger: active.trigger,
    stopReason: opts.reason,
    scheduledStartUtc: active.startTimeUtc,
    startedAtUtc: active.startedAtUtc,
    nowUtc: new Date().toISOString()
  })
  const deliver = decision === 'deliver'
  if (!deliver) pendingDiscardKey = active.idempotencyKey

  logger().info('[recording] sending auto-stop to renderer', {
    eventId: active.eventId,
    idempotencyKey: active.idempotencyKey,
    reason: opts.reason,
    deliver
  })

  const payload = { eventId: active.eventId, idempotencyKey: active.idempotencyKey, deliver }
  awaitAutoStop(active.idempotencyKey, payload)
  if (!mainWindow || mainWindow.isDestroyed()) {
    logger().warn('[recording] auto-stop pending: no main window')
    return
  }
  dispatchPendingAutoStop()
}

export function handleRendererRecordingReady(): void {
  rendererRecordingReady = true
  if (pendingAutoStop &&
      getRecordingStateMachine().getActiveRecording()?.idempotencyKey === pendingAutoStop.key &&
      mainWindow && !mainWindow.isDestroyed()) {
    dispatchPendingAutoStop()
  }
  sendPendingAutoStart()
}

export function handleRendererRecordingNotReady(): void {
  rendererRecordingReady = false
  manualStartAttempt = null
  if (pendingAutoStart?.attemptId) abandonDispatchedAutoStart()
}

/** Only a destroyed or replaced document can abandon its capture or finalization.
 * A readiness change (such as sign-out) does not establish document loss. */
export function handleRecordingRendererLost(): boolean {
  const interruptedStart = Boolean(pendingAutoStart?.attemptId || manualStartAttempt)
  handleRendererRecordingNotReady()
  const sm = getRecordingStateMachine()
  const interruptedCapture = sm.getActiveRecording() !== null
  if (!interruptedCapture && !captureAwaitingFinalization) {
    if (interruptedStart) logger().warn('[recording] renderer lost during startup; attempt abandoned')
    return interruptedStart
  }
  if (interruptedCapture) {
    sm.stopRecording()
    releaseCaptureControls()
  }
  captureAwaitingFinalization = null
  pendingDiscardKey = null
  // No discard ACK: keep the completed key and leave any saved files/spill alone.
  sm.completeProcessing()
  logger().warn(interruptedCapture
    ? '[recording] renderer lost during capture; retaining any local audio'
    : '[recording] renderer lost during finalization; retaining any local audio')
  return true
}

export function isRendererRecordingReady(): boolean {
  return rendererRecordingReady
}

/** Recheck the dispatch before creating a draft, opening media and acknowledging capture. */
export function validatePendingAutoStart(attemptId: string, allowed: (recording: ActiveRecording) => boolean): boolean {
  const pending = pendingAutoStart
  if (!pending || pending.attemptId !== attemptId) return false
  if (rendererRecordingReady && allowed(pending)) {
    pending.claimed = true
    return true
  }
  clearPendingAutoStart()
  logger().info('[recording] pending start no longer authorized')
  return false
}

/** Only a current, validated auto-start can create or resume its own draft. */
export function requestAutoStartDraft(
  attemptId: unknown, owner: string, create: () => Promise<ApiResponse>
): Promise<ApiResponse> | null {
  const pending = pendingAutoStart
  if (typeof attemptId !== 'string' || !rendererRecordingReady ||
      pending?.attemptId !== attemptId || !pending.claimed) return null
  const now = Date.now()
  for (const [key, entry] of startupDrafts) {
    if (entry.expiresAt <= now) startupDrafts.delete(key)
  }
  const key = JSON.stringify([owner, pending.idempotencyKey])
  if (pending.draftCacheKey && pending.draftCacheKey !== key) return null
  pending.draftCacheKey = key
  const cached = startupDrafts.get(key)
  if (cached) return cached.response
  // Also retain an ambiguous failure response: POST may have committed even
  // when its reply was lost. Capture can still proceed with local recovery.
  const response = create()
  const expiresAt = Math.max(now, Date.parse(pending.endTimeUtc) || 0) + 60 * 60_000
  startupDrafts.set(key, { response, expiresAt })
  return response
}

function clearPendingAutoStart(): void {
  const pending = pendingAutoStart
  pendingAutoStart = null
  clearAutoStartAckTimer()
  // A refused or timed-out attempt may have already created its draft, and the
  // renderer deletes that draft. Drop the cached response too, or the retry
  // captures against a meeting id that no longer exists.
  if (pending?.claimed && pending.draftCacheKey) startupDrafts.delete(pending.draftCacheKey)
  if (pending) notifyJoinWatch('onRecordingStartFailed', pending.idempotencyKey)
}

function abandonDispatchedAutoStart(): void {
  // After validation the renderer may already have posted a draft. Do not
  // repeat the logical key on uncertainty; unrelated starts remain free.
  if (pendingAutoStart?.claimed) interruptedAutoStartKeys.add(pendingAutoStart.idempotencyKey)
  clearPendingAutoStart()
}

export function handleRendererRecordingStarted(): void {
  const sm = getRecordingStateMachine()
  if (pendingAutoStart) {
    const { attemptId: _attemptId, claimed: _claimed, draftCacheKey, ...recording } = pendingAutoStart
    // Successful capture owns the draft. A later J4 discard still follows
    // the ordinary delete-and-rearm contract rather than reusing that draft.
    if (draftCacheKey) startupDrafts.delete(draftCacheKey)
    pendingAutoStart = null
    clearAutoStartAckTimer()
    recordingPaused = false
    // startedAtUtc is stamped at the renderer's ack — the moment capture
    // really began — because the J4 false-start rule measures recording
    // duration from here, not from the scheduled start.
    sm.startAutoRecording({ ...recording, startedAtUtc: new Date().toISOString() })
    blockSleepWhileRecording()
    scheduleAutoStop(recording)
    // Attach-aware arm (spec E5): when the registrar already parked a watch
    // for this meeting at calendar discovery, the poller attaches to it and
    // baseline-drains instead of registering. Deps stay at the configured
    // default (`undefined` selects it).
    armCallSignals(recording, undefined, (hash) => registrarHooks?.hasActiveWatch(hash) ?? false)
    notifyAutoRecordingStarted(recording)
    notifyJoinWatch('onRecordingStarted', recording.idempotencyKey)
  }
  logger().info('[recording] renderer confirmed recording started', {
    state: sm.getState()
  })
}

export function canStartManualRecording(): boolean {
  return !pendingAutoStart && getRecordingStateMachine().getState() === 'idle'
}

export function issueManualStartAttempt(): string | null {
  if (!rendererRecordingReady || !canStartManualRecording()) return null
  manualStartAttempt = randomUUID()
  return manualStartAttempt
}

export function validateManualStartAttempt(attemptId: string): boolean {
  return rendererRecordingReady && typeof attemptId === 'string' && manualStartAttempt === attemptId && canStartManualRecording()
}

export function releaseManualStartAttempt(attemptId: string): void {
  if (manualStartAttempt === attemptId) manualStartAttempt = null
}

export function registerManualRecording(recording: ActiveRecording & { title?: string }): boolean {
  const sm = getRecordingStateMachine()
  if (!canStartManualRecording()) {
    logger().warn('[recording] manual recording ignored: another recording is active', {
      idempotencyKey: recording.idempotencyKey
    })
    return false
  }
  recordingPaused = false
  sm.startManualRecording({
    ...recording,
    source: 'manual',
    // Manual starts register after capture already began, so "now" is the
    // honest start-of-capture stamp (the auto path stamps at renderer ack).
    startedAtUtc: new Date().toISOString(),
    metadata: recording.title ? { title: recording.title } : recording.metadata
  })
  blockSleepWhileRecording()
  // IN-479: ad-hoc recordings carry a planned end (duration chosen at start,
  // default 30 min), so the scheduled-end auto-stop, ending-soon reminder,
  // and Extend flow all arm exactly as they do for calendar meetings.
  scheduleAutoStop(recording)
  logger().info('[recording] manual recording registered', {
    eventId: recording.eventId,
    idempotencyKey: recording.idempotencyKey,
    endTimeUtc: recording.endTimeUtc
  })
  // Fired for symmetry with the auto path. Manual keys are backend meeting
  // ids / `manual-<ts>`, never the calendar idempotency key, so the join
  // engine's per-meeting `noteRecordingStarted` no-ops on them; the real
  // suppression of polling/prompting while a manual recording runs is the
  // engine's `isRecordingActive()` check.
  notifyJoinWatch('onRecordingStarted', recording.idempotencyKey)
  return true
}

/** Capture is off; keep the processing gate and final discard decision until finalization. */
export function handleRendererCaptureEnded(recordingKey: string): boolean {
  const sm = getRecordingStateMachine()
  const active = sm.getActiveRecording()
  if (!active || active.idempotencyKey !== recordingKey) return false
  captureAwaitingFinalization = sm.stopRecording()
  releaseCaptureControls()
  logger().info('[recording] capture ended; finalizing locally')
  return true
}

function releaseCaptureControls(): void {
  closePausedToastAndDisarm()
  clearAutoStopRetry()
  recordingPaused = false
  resetAutoStopState()
  unblockSleep()
}

/**
 * The renderer confirmed the stop. `opts.discarded` is the renderer's own
 * report of what it did (preload `notifyRecordingStopped`): only a
 * renderer-confirmed discard forgets the key and re-arms the meeting (J4).
 * Main's send-time `deliver` decision is a cross-check, not the authority —
 * a user Stop during grace may already be uploading when grace expires, in
 * which case the renderer coalesces the discard request and delivers; had
 * main re-armed on its own decision the meeting could record twice.
 */
export function handleRendererRecordingStopped(opts?: { discarded?: boolean; recordingKey?: string }): boolean {
  const sm = getRecordingStateMachine()
  const recording = captureAwaitingFinalization ?? sm.getActiveRecording()
  if (!recording || (opts?.recordingKey !== undefined && opts.recordingKey !== recording.idempotencyKey)) return false
  if (!captureAwaitingFinalization) handleRendererCaptureEnded(recording.idempotencyKey)
  const finished = captureAwaitingFinalization
  captureAwaitingFinalization = null
  if (finished) {
    logger().info('[recording] recording finished', {
      eventId: finished.eventId,
      idempotencyKey: finished.idempotencyKey
    })
  }

  // Transition back to idle after processing
  sm.completeProcessing()

  const expectedDiscard = finished !== null && pendingDiscardKey === finished.idempotencyKey
  const rendererDiscarded = opts?.discarded === true
  pendingDiscardKey = null
  if (!finished) return false

  if (expectedDiscard !== rendererDiscarded) {
    // The renderer knows what it did; follow it, but say so — a mismatch is
    // either the coalesced-upload race above or a contract drift worth seeing.
    logger().warn('[recording] discard confirmation mismatch', {
      idempotencyKey: finished.idempotencyKey,
      expectedDiscard,
      rendererDiscarded
    })
  }
  if (rendererDiscarded) {
    // J4 false start: the renderer dropped the spill, so the key must not
    // stay "completed" — forget it so a later real join records afresh.
    sm.forgetCompleted(finished.idempotencyKey)
    logger().info('[recording] false start discarded; meeting re-armed', {
      idempotencyKey: finished.idempotencyKey
    })
    notifyJoinWatch('onRecordingDiscarded', finished.idempotencyKey)
  }
  return true
}

export function handleRendererStopFailed(message: string): void {
  // Capture may still be active. Do not transition to idle or mark the key
  // complete; any outstanding automatic stop keeps retrying until ACK.
  logger().warn('[recording] renderer failed to stop capture', { message })
}

export function handleRendererRecordingError(message: string): void {
  closePausedToastAndDisarm()
  clearAutoStopRetry()

  recordingPaused = false
  resetAutoStopState()
  unblockSleep()
  clearAutoStartAckTimer()
  // An error before the start was acked means the auto-start never became a
  // recording; an error on a running recording is an ordinary stop.
  const unackedStartKey = pendingAutoStart?.idempotencyKey ?? null
  pendingAutoStart = null
  pendingDiscardKey = null
  captureAwaitingFinalization = null

  const sm = getRecordingStateMachine()
  sm.stopRecording()
  sm.completeProcessing()

  logger().warn('[recording] renderer reported error', { message })
  if (unackedStartKey) notifyJoinWatch('onRecordingStartFailed', unackedStartKey)
}

function sendPendingAutoStart(): boolean {
  const pending = pendingAutoStart
  if (!pending || pending.attemptId) return false
  if (!mainWindow || mainWindow.isDestroyed()) {
    logger().warn('[recording] cannot send pending auto-start: no main window')
    clearPendingAutoStart()
    return false
  }
  const attemptId = randomUUID()
  pending.attemptId = attemptId
  try {
    mainWindow.webContents.send('recording:auto-start-request', {
      eventId: pending.eventId,
      idempotencyKey: pending.idempotencyKey,
      startTimeUtc: pending.startTimeUtc,
      endTimeUtc: pending.endTimeUtc,
      source: pending.source,
      metadata: pending.metadata,
      attemptId
    })
  } catch {
    logger().warn('[recording] could not dispatch recording start')
    clearPendingAutoStart()
    return false
  }
  autoStartAckTimer = setTimeout(() => {
    if (pendingAutoStart?.attemptId !== attemptId) return
    logger().warn('[recording] auto-start ack timeout; returning to idle', { timeoutMs: autoStartAckTimeoutMs })
    // Do not suppress the meeting: startup may simply have outrun the budget.
    // A retry reuses the cached draft for this session, so it cannot duplicate.
    clearPendingAutoStart()
  }, autoStartAckTimeoutMs)
  return true
}

function clearAutoStartAckTimer(): void {
  if (autoStartAckTimer) {
    clearTimeout(autoStartAckTimer)
    autoStartAckTimer = null
  }
}

function scheduleAutoStop(recording: ActiveRecording): void {
  autoStopEndMs = new Date(recording.endTimeUtc).getTime()
  rescheduleAutoStopTimers(recording)
}

/** (Re)arm the auto-stop and 5-min-before reminder timers to `autoStopEndMs`. */
function rescheduleAutoStopTimers(recording: ActiveRecording): void {
  clearAutoStopTimer()
  clearAutoStopReminder()
  // A visible "ends in 5 minutes" no longer holds once the end moves (Extend);
  // the new end gets its own reminder below if it is still due.
  closeEndingSoonToast()
  if (autoStopEndMs === null) return

  const delayMs = Math.max(0, autoStopEndMs - Date.now())
  logger().info('[recording] scheduling auto-stop', {
    eventId: recording.eventId,
    delayMs,
    endTimeUtc: new Date(autoStopEndMs).toISOString()
  })
  autoStopTimer = setTimeout(() => {
    autoStopTimer = null
    logger().info('[recording] auto-stop timer fired', { eventId: recording.eventId })
    sendAutoStopRequest({ reason: 'scheduled_end' })
  }, delayMs)

  const reminderPlan = getEndReminderPlan(autoStopEndMs)
  if (reminderPlan.kind === 'scheduled') {
    const plannedEndMs = autoStopEndMs
    logger().info('[recording] scheduling ending-soon reminder', {
      eventId: recording.eventId,
      delayMs: reminderPlan.delayMs,
      endTimeUtc: new Date(plannedEndMs).toISOString()
    })
    autoStopReminderTimer = setTimeout(() => {
      autoStopReminderTimer = null
      if (autoStopEndMs !== plannedEndMs) {
        logger().info('[recording] ending-soon reminder ignored after reschedule', { eventId: recording.eventId })
        return
      }
      sendEndingSoonReminder(recording, plannedEndMs, 'timer')
    }, reminderPlan.delayMs)
  } else if (reminderPlan.kind === 'immediate') {
    logger().info('[recording] sending ending-soon reminder immediately', {
      eventId: recording.eventId,
      endTimeUtc: new Date(autoStopEndMs).toISOString()
    })
    sendEndingSoonReminder(recording, autoStopEndMs, 'immediate')
  } else {
    logger().info('[recording] ending-soon reminder skipped', {
      eventId: recording.eventId,
      reason: reminderPlan.reason
    })
  }
}

/**
 * Push the scheduled auto-stop out by one increment (IN-117). Returns the new
 * end time, or null when no recording with a scheduled end is active (auto or
 * timed ad-hoc — IN-479).
 */
export function extendAutoStop(incrementMs: number = EXTEND_INCREMENT_MS): { endTimeUtc: string } | null {
  const sm = getRecordingStateMachine()
  const active = sm.getActiveRecording()
  if (!active || autoStopEndMs === null) {
    logger().info('[recording] extend ignored: no active recording with a scheduled end')
    return null
  }
  // Extend from the later of (scheduled end, now) so a press near the wire
  // always buys a full increment of usable recording time.
  autoStopEndMs = Math.max(autoStopEndMs, Date.now()) + incrementMs
  rescheduleAutoStopTimers(active)
  const endTimeUtc = new Date(autoStopEndMs).toISOString()
  logger().info('[recording] recording extended', {
    eventId: active.eventId,
    incrementMs,
    endTimeUtc
  })
  return { endTimeUtc }
}

function sendEndingSoonReminder(
  recording: ActiveRecording,
  scheduledEndMs: number,
  trigger: 'timer' | 'immediate'
): void {
  if (reminderNotifiedForEndMs === scheduledEndMs) {
    logger().info('[recording] ending-soon reminder skipped: already sent for scheduled end', {
      eventId: recording.eventId,
      trigger
    })
    return
  }
  reminderNotifiedForEndMs = scheduledEndMs
  logger().info('[recording] showing ending-soon reminder', {
    eventId: recording.eventId,
    trigger,
    endTimeUtc: new Date(scheduledEndMs).toISOString()
  })
  notifyMeetingEndingSoon(recording)
}

// Ending-soon toast handle + lifetime timer (19 Aug 2026 with DA): the toast
// stays the full 5 min it talks about, but is closed early when the recording
// stops or is extended — a stale "ends in 5 minutes" is worse than none.
let endingSoonToastNotification: Notification | null = null
let endingSoonToastTimer: ReturnType<typeof setTimeout> | null = null

function notifyMeetingEndingSoon(recording: ActiveRecording): void {
  if (!Notification?.isSupported?.()) {
    logger().warn('[recording] ending-soon notification unsupported by Electron')
    return
  }
  closeEndingSoonToast()
  const title = meetingTitleFrom(recording.metadata)
  const body = title
    ? `"${title}" is scheduled to end in 5 minutes.`
    : 'Recording is scheduled to end in 5 minutes.'
  try {
    if (process.platform === 'win32') {
      // Sticky reminder toast with Extend/Dismiss buttons (IN-124, IN-477).
      // The Extend button activates the app with `mn-extend`, handled by the
      // single-instance hook in index.ts.
      endingSoonToastNotification = new Notification({ toastXml: buildEndingSoonToastXml(body) })
      logger().info('[recording] ending-soon Windows toast requested')
    } else {
      // Silent: the renderer plays the Notetaker chime instead (IN-477).
      endingSoonToastNotification = new Notification({ title: 'Meeting Notetaker', body, silent: true })
      logger().info('[recording] ending-soon notification requested')
    }
    endingSoonToastNotification.show()
    endingSoonToastTimer = setTimeout(closeEndingSoonToast, ENDING_SOON_TOAST_LIFETIME_MS)
    playNotificationChime()
  } catch (err) {
    endingSoonToastNotification = null
    logger().warn('[recording] could not show ending-soon notification', {
      message: err instanceof Error ? err.message : String(err)
    })
  }
}

/** Close the ending-soon toast if showing. Safe when none is — called on
 *  every terminal transition and on Extend (the toast's premise is gone). */
function closeEndingSoonToast(): void {
  if (endingSoonToastTimer) {
    clearTimeout(endingSoonToastTimer)
    endingSoonToastTimer = null
  }
  const notification = endingSoonToastNotification
  endingSoonToastNotification = null
  try {
    notification?.close()
  } catch {
    // Already gone (dismissed by the user or by Windows) — nothing to do.
  }
}

// Kept module-level so closeRecordingPausedToast() can .close() the toast the
// call-signal machine asked us to show (call-signals.ts's disarmCallSignals
// doc comment, obligation 1: a visible toast must be closed before disarm).
let pausedToastNotification: Notification | null = null

/**
 * "Recording paused — you left the meeting" toast (meeting-call-events,
 * Task 13). Driven by the call-signal machine's `showPausedToast` action, not
 * called directly elsewhere. Same win32-toast / other-platforms-notification
 * split as notifyMeetingEndingSoon; unlike that one, the instance is kept so
 * closeRecordingPausedToast() can dismiss it early.
 */
export function showRecordingPausedToast(): void {
  if (!Notification?.isSupported?.()) {
    logger().warn('[recording] paused-toast notification unsupported by Electron')
    return
  }
  // Clear/replace any toast already on screen before showing the new one.
  closeRecordingPausedToast()
  const body = 'Looks like you left the meeting — recording paused. Upload now, or keep recording?'
  try {
    if (process.platform === 'win32') {
      // Sticky reminder toast with Upload now/Keep recording buttons, same
      // protocol-activation convention as the ending-soon toast above.
      pausedToastNotification = new Notification({ toastXml: buildRecordingPausedToastXml(body) })
      logger().info('[recording] paused Windows toast requested')
    } else {
      // Silent: the renderer plays the Notetaker chime instead (IN-477).
      pausedToastNotification = new Notification({ title: 'Meeting Notetaker', body, silent: true })
      logger().info('[recording] paused notification requested')
    }
    pausedToastNotification.show()
    playNotificationChime()
  } catch (err) {
    pausedToastNotification = null
    logger().warn('[recording] could not show paused-recording notification', {
      message: err instanceof Error ? err.message : String(err)
    })
  }
}

/** Close the paused-recording toast if one is showing. Safe to call when none
 *  is showing — the call-signal machine closes defensively on every terminal
 *  transition, and this is the disarm-path guard too. */
export function closeRecordingPausedToast(): void {
  if (!pausedToastNotification) return
  const notification = pausedToastNotification
  pausedToastNotification = null
  try {
    notification.close()
  } catch (err) {
    logger().warn('[recording] could not close paused-recording notification', {
      message: err instanceof Error ? err.message : String(err)
    })
  }
}

/**
 * Close a visible paused toast, then disarm the call-signal poller. Every
 * recording-teardown path (stopped, error, cleanup) shares this exact
 * ordering: call-signals.ts's disarmCallSignals doc comment requires the
 * toast closed FIRST, because `dispose()` fires no actions and a sticky
 * toast would otherwise outlive the recording — and disarming is never the
 * stop itself (this module's own teardown in each caller is the real stop
 * path). closeRecordingPausedToast() is already a safe no-op when nothing is
 * showing, so callers need no visibility check of their own.
 *
 * Disarm follows watch ownership: a fallback register-mode poller deletes the
 * watch it created; an attach-mode poller leaves the registrar-owned watch
 * parked for the rest of the live meeting.
 */
function closePausedToastAndDisarm(): void {
  closeRecordingPausedToast()
  disarmCallSignals()
}

/** True while a recording with a scheduled end is active (extendable). */
export function hasExtendableRecording(): boolean {
  return getRecordingStateMachine().getState() === 'recording' && autoStopEndMs !== null
}

/**
 * Extend the active recording from a main-process trigger (tray menu or toast
 * button) and push the new end time to the renderer so its countdown updates.
 */
export function extendActiveRecordingFromMain(): void {
  const result = extendAutoStop()
  if (result && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('recording:end-extended', result)
  }
}

function clearAutoStopTimer(): void {
  if (autoStopTimer) {
    clearTimeout(autoStopTimer)
    autoStopTimer = null
  }
}

function clearAutoStopReminder(): void {
  if (autoStopReminderTimer) {
    clearTimeout(autoStopReminderTimer)
    autoStopReminderTimer = null
  }
}

/** Tear down all auto-stop scheduling — used at every terminal transition.
 *  Also closes the recording's own toasts (started, ending-soon): none of
 *  them may outlive the recording they describe. */
function resetAutoStopState(): void {
  clearAutoStopTimer()
  clearAutoStopReminder()
  closeRecordingStartedToast()
  closeEndingSoonToast()
  reminderNotifiedForEndMs = null
  autoStopEndMs = null
}

export function cleanupRecordingIpc(): void {
  closePausedToastAndDisarm()
  clearAutoStopRetry()
  resetAutoStopState()
  unblockSleep()
  clearAutoStartAckTimer()
  pendingAutoStart = null
  pendingDiscardKey = null
  captureAwaitingFinalization = null
  rendererRecordingReady = false
  manualStartAttempt = null
  interruptedAutoStartKeys.clear()
  startupDrafts.clear()
  mainWindow = null
  recordingSM = null
  autoStartAckTimeoutMs = 60_000
  autoStopRetryMs = DEFAULT_AUTO_STOP_RETRY_MS
}
