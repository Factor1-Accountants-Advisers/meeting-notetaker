import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireGraphTokenSilent, getMsalConfigStatus } from '../src/main/auth-msal.ts'
import { getRetryAfterMs } from '../src/main/graph/client.ts'
import { decideGraphEvent } from '../src/main/graph/filter.ts'
import { normaliseGraphEvent } from '../src/main/graph/normalise.ts'
import { detectGraphMeetings } from '../src/main/graph/poller.ts'
import { syncGraphDetectionOnce, startGraphDetectionRuntime, refreshGraphCalendarAndResumePolling } from '../src/main/graph/runtime.ts'
import {
  EMPTY_GRAPH_SCHEDULER_STATE,
  readGraphSchedulerState,
  writeGraphSchedulerState
} from '../src/main/graph/store.ts'
import { evaluateHostGate } from '../src/main/graph/host-gate.ts'
import { logger } from '../src/main/logger.ts'
import { createRecordingStateMachine } from '../src/main/recording-state.ts'
import {
  cleanupRecordingIpc,
  configureJoinWatchHooks,
  extendAutoStop,
  getEndReminderPlan,
  getRecordingStateMachine,
  handleRendererCaptureEnded,
  handleRecordingRendererLost,
  requestAutoStartDraft,
  validatePendingAutoStart,
  handleRendererRecordingError,
  handleRendererStopFailed,
  handleRendererRecordingReady,
  hasPendingAutoStart,
  handleRendererRecordingStarted,
  handleRendererRecordingStopped,
  hasExtendableRecording,
  issueManualStartAttempt,
  validateManualStartAttempt,
  releaseManualStartAttempt,
  registerManualRecording,
  sendAutoStartRequest,
  sendAutoStopRequest,
  sendTrayRecordingControl,
  setAutoStartAckTimeoutMsForTest,
  setAutoStopRetryMsForTest,
  setMainWindow
} from '../src/main/recording-ipc.ts'
import { parseGraphDateTime } from '../src/main/graph/time.ts'
import type { GraphDecisionReason, GraphFilterOptions, RawGraphEvent } from '../src/main/graph/types.ts'

const now = new Date('2026-06-26T00:58:00.000Z')
const options: GraphFilterOptions = {
  now,
  lookaheadMs: 24 * 60 * 60 * 1000,
  autoStartLeadMs: 3 * 60 * 1000,
  graceMs: 10 * 60 * 1000,
  requireOnlineMeeting: true,
  requireOrganizerForAutoRecord: true,
  excludePrivateEvents: true
}

const signedInEmail = 'joseph@factor1.com.au'

function baseEvent(overrides: Partial<RawGraphEvent> = {}): RawGraphEvent {
  return {
    id: 'event-base',
    iCalUId: 'ical-base',
    subject: 'Client meeting',
    bodyPreview: 'Quarterly review agenda',
    start: { dateTime: '2026-06-26T01:00:00', timeZone: 'UTC' },
    end: { dateTime: '2026-06-26T02:00:00', timeZone: 'UTC' },
    isCancelled: false,
    isAllDay: false,
    showAs: 'busy',
    sensitivity: 'normal',
    isOrganizer: true,
    organizer: { emailAddress: { name: 'Joseph', address: signedInEmail } },
    attendees: [
      { emailAddress: { name: 'Joseph', address: signedInEmail }, status: { response: 'accepted' } },
      { emailAddress: { name: 'Client', address: 'client@example.com' }, status: { response: 'accepted' } }
    ],
    responseStatus: { response: 'accepted' },
    isOnlineMeeting: true,
    onlineMeetingProvider: 'teamsForBusiness',
    onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/redacted' },
    ...overrides
  }
}

function decisionFor(event: RawGraphEvent) {
  return decideGraphEvent(normaliseGraphEvent(event, { signedInEmail }), options)
}

function expectReason(name: string, event: RawGraphEvent, reason: GraphDecisionReason): void {
  const decision = decisionFor(event)
  assert.equal(decision.reason, reason, `${name}: expected ${reason}, got ${decision.reason}`)
}

function fakeWindow(): { window: any; sent: { channel: string; data: unknown }[] } {
  const sent: { channel: string; data: unknown }[] = []
  return {
    window: {
      isDestroyed: () => false,
      show: () => undefined,
      hide: () => undefined,
      webContents: {
        send: (channel: string, data: unknown) => sent.push({ channel, data })
      }
    },
    sent
  }
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitUntil(label: string, predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await wait(10)
  }
  assert.fail(`${label} did not complete within ${timeoutMs}ms`)
}

async function main(): Promise<void> {
  expectReason('cancelled Teams meeting', baseEvent({ id: 'cancelled', isCancelled: true }), 'cancelled')
  expectReason('all-day event', baseEvent({ id: 'all-day', isAllDay: true }), 'all_day')
  expectReason('free focus block', baseEvent({ id: 'free', showAs: 'free' }), 'free_time')
  expectReason(
    'declined meeting',
    baseEvent({
      id: 'declined',
      attendees: [
        { emailAddress: { name: 'Joseph', address: signedInEmail }, status: { response: 'declined' } }
      ],
      responseStatus: { response: 'accepted' }
    }),
    'declined'
  )
  expectReason('private meeting pending policy', baseEvent({ id: 'private', sensitivity: 'private' }), 'private_event_pending_policy')
  expectReason('non-organiser meeting remains candidate but not auto eligible', baseEvent({ id: 'non-organiser', isOrganizer: false }), 'not_organizer')
  expectReason('missing online metadata', baseEvent({ id: 'offline', isOnlineMeeting: false, onlineMeeting: undefined }), 'not_online_meeting')
  expectReason(
    'already ended meeting',
    baseEvent({ id: 'ended', start: { dateTime: '2026-06-25T22:00:00Z' }, end: { dateTime: '2026-06-25T23:00:00Z' } }),
    'already_ended'
  )
  expectReason(
    'outside lookahead',
    baseEvent({ id: 'future', start: { dateTime: '2026-06-27T02:00:01Z' }, end: { dateTime: '2026-06-27T03:00:00Z' } }),
    'outside_lookahead'
  )
  expectReason(
    'future meeting before auto-start window',
    baseEvent({ id: 'not-due-yet', start: { dateTime: '2026-06-26T03:00:00Z' }, end: { dateTime: '2026-06-26T03:30:00Z' } }),
    'not_due_yet'
  )
  expectReason(
    'recently ended meeting is not auto eligible',
    baseEvent({ id: 'recently-ended', start: { dateTime: '2026-06-26T00:00:00Z' }, end: { dateTime: '2026-06-26T00:55:00Z' } }),
    'already_ended'
  )

  const notDueYet = decisionFor(baseEvent({ id: 'not-due-auto', start: { dateTime: '2026-06-26T03:00:00Z' }, end: { dateTime: '2026-06-26T03:30:00Z' } }))
  assert.equal(notDueYet.status, 'candidate')
  assert.equal(notDueYet.autoRecordEligible, false)

  const organiser = decisionFor(baseEvent({ id: 'organiser' }))
  assert.equal(organiser.status, 'candidate')
  assert.equal(organiser.reason, 'eligible')
  assert.equal(organiser.autoRecordEligible, true)
  assert.equal(organiser.idempotencyKey, 'organiser:2026-06-26T01:00:00.000Z')
  assert.equal(organiser.metadata.title, 'Client meeting')
  assert.equal(organiser.metadata.meetingId, 'organiser')
  // Legacy Slice 1 field: carries iCalUId, not the true online meeting id.
  // Kept for stored-metadata compatibility; icalUid is the honest name (IN-384).
  assert.equal(organiser.metadata.onlineMeetingId, 'ical-base')
  assert.equal(organiser.metadata.icalUid, 'ical-base')
  assert.equal(organiser.metadata.joinWebUrl, 'https://teams.microsoft.com/l/meetup-join/redacted')
  assert.equal(organiser.metadata.organizerEmail, signedInEmail)
  assert.equal(organiser.metadata.organizerName, 'Joseph')
  assert.equal(organiser.metadata.scheduledStartUtc, '2026-06-26T01:00:00.000Z')
  assert.equal(organiser.metadata.description, 'Quarterly review agenda')
  assert.equal(organiser.metadata.attendees.length, 2)
  assert.equal(organiser.metadata.attendees[1].email, 'client@example.com')
  assert.equal(organiser.logContext.eventIdHash.length, 12)

  const nonOrganiser = decisionFor(baseEvent({ id: 'non-organiser-auto', isOrganizer: false }))
  assert.equal(nonOrganiser.status, 'candidate')
  assert.equal(nonOrganiser.autoRecordEligible, false)

  // Host-gate (IN-67): explicit organiser-only boundary
  const organiserGate = evaluateHostGate(organiser, signedInEmail)
  assert.equal(organiserGate.allowed, true)
  assert.equal(organiserGate.reason, 'organizer_verified')

  const nonOrganiserGate = evaluateHostGate(nonOrganiser, signedInEmail)
  assert.equal(nonOrganiserGate.allowed, false)
  assert.equal(nonOrganiserGate.reason, 'not_auto_record_eligible')

  const excludedGate = evaluateHostGate(
    decisionFor(baseEvent({ id: 'excluded-gate', isCancelled: true })),
    signedInEmail
  )
  assert.equal(excludedGate.allowed, false)
  assert.equal(excludedGate.reason, 'excluded_by_filter')

  const noEmailGate = evaluateHostGate(organiser)
  assert.equal(noEmailGate.allowed, true)
  assert.equal(noEmailGate.reason, 'organizer_confirmed')

  const batch = detectGraphMeetings(
    [baseEvent({ id: 'batch-eligible' }), baseEvent({ id: 'batch-cancelled', isCancelled: true })],
    { signedInEmail, filter: options }
  )
  assert.equal(batch.decisions.length, 2)
  assert.equal(batch.candidates.length, 1)
  assert.equal(batch.autoRecordEligible.length, 1)
  assert.equal(batch.excluded.length, 1)

  const phOffset = parseGraphDateTime({ dateTime: '2026-06-26T09:00:00+08:00', timeZone: 'Singapore Standard Time' })
  assert.deepEqual(phOffset, { ok: true, utc: '2026-06-26T01:00:00.000Z' })

  const auOffset = parseGraphDateTime({ dateTime: '2026-06-26T11:00:00+10:00', timeZone: 'AUS Eastern Standard Time' })
  assert.deepEqual(auOffset, { ok: true, utc: '2026-06-26T01:00:00.000Z' })

  const utcWithoutOffset = parseGraphDateTime({ dateTime: '2026-06-26T01:00:00', timeZone: 'UTC' })
  assert.deepEqual(utcWithoutOffset, { ok: true, utc: '2026-06-26T01:00:00.000Z' })

  const unsupportedNamedZone = parseGraphDateTime({ dateTime: '2026-06-26T09:00:00', timeZone: 'Singapore Standard Time' })
  assert.equal(unsupportedNamedZone.ok, false)
  assert.equal(unsupportedNamedZone.reason, 'unsupported_timezone')

  assert.equal(getRetryAfterMs('10'), 10_000)
  assert.equal(getRetryAfterMs('not-a-date'), 30_000)

  // IN-124: an ending reminder must not disappear when recording starts inside
  // its five-minute window. There is exactly one attempt per scheduled end.
  const reminderNow = Date.parse('2026-07-13T00:00:00.000Z')
  assert.deepEqual(getEndReminderPlan(reminderNow + 10 * 60_000, reminderNow), {
    kind: 'scheduled',
    delayMs: 5 * 60_000
  })
  assert.deepEqual(getEndReminderPlan(reminderNow + 2 * 60_000, reminderNow), { kind: 'immediate' })
  assert.deepEqual(getEndReminderPlan(reminderNow, reminderNow), { kind: 'skip', reason: 'ended' })

  const missingMsalConfig = getMsalConfigStatus({})
  assert.equal(missingMsalConfig.configured, false)
  assert.deepEqual(missingMsalConfig.missing, ['MN_ENTRA_CLIENT_ID', 'MN_ENTRA_TENANT_ID'])
  const noToken = await acquireGraphTokenSilent(undefined, {})
  assert.equal(noToken.accessToken, null)
  assert.equal(noToken.reason, 'missing_config')

  const configuredMsalConfig = getMsalConfigStatus({
    MN_ENTRA_CLIENT_ID: 'client-id',
    MN_ENTRA_TENANT_ID: 'tenant-id'
  })
  assert.equal(configuredMsalConfig.configured, true)
  assert.equal(configuredMsalConfig.config?.authority, 'https://login.microsoftonline.com/tenant-id')

  // Recording state machine (IN-66)
  const sm = createRecordingStateMachine()
  assert.equal(sm.getState(), 'idle')
  assert.equal(sm.getActiveRecording(), null)

  // Can start auto when idle
  assert.equal(sm.canStartAutoRecording('key-1'), true)

  // Start auto recording
  sm.startAutoRecording({
    eventId: 'event-1',
    idempotencyKey: 'key-1',
    startTimeUtc: '2026-06-26T01:00:00.000Z',
    endTimeUtc: '2026-06-26T02:00:00.000Z',
    source: 'auto'
  })
  assert.equal(sm.getState(), 'recording')
  assert.equal(sm.getActiveRecording()?.eventId, 'event-1')

  // Cannot start another auto while recording
  assert.equal(sm.canStartAutoRecording('key-2'), false)

  // Stop transitions to processing
  const finished = sm.stopRecording()
  assert.equal(finished?.eventId, 'event-1')
  assert.equal(sm.getState(), 'processing')

  // Complete processing returns to idle
  sm.completeProcessing()
  assert.equal(sm.getState(), 'idle')

  // IN-126: a manual Home recording is tracked in the same state machine so
  // tray Pause/Resume/Stop controls work and Graph cannot start over it.
  sm.startManualRecording({
    eventId: 'manual-event',
    idempotencyKey: 'manual-key',
    startTimeUtc: '2026-06-26T02:00:00.000Z',
    endTimeUtc: '2026-06-26T10:00:00.000Z',
    source: 'manual'
  })
  assert.equal(sm.getState(), 'recording')
  assert.equal(sm.getActiveRecording()?.source, 'manual')
  assert.equal(sm.canStartAutoRecording('key-after-manual'), false)
  sm.stopRecording()
  sm.completeProcessing()
  assert.equal(sm.getState(), 'idle')

  // Cannot re-record the same key
  assert.equal(sm.canStartAutoRecording('key-1'), false)
  assert.equal(sm.canStartAutoRecording('key-2'), true)
  assert.equal(sm.canStartAutoRecording('key-3'), true)

  // join-trigger (spec J4): a discarded false start must be able to auto-record again.
  {
    const sm = createRecordingStateMachine()
    sm.startAutoRecording({
      eventId: 'e',
      idempotencyKey: 'k',
      startTimeUtc: 'x',
      endTimeUtc: 'y',
      source: 'auto',
      trigger: 'join'
    })
    assert.equal(sm.getActiveRecording()?.trigger, 'join')
    sm.stopRecording()
    sm.completeProcessing()
    assert.equal(sm.canStartAutoRecording('k'), false, 'completed key blocks')
    sm.forgetCompleted('k')
    assert.equal(sm.canStartAutoRecording('k'), true, 'forgetCompleted re-arms')
    sm.forgetCompleted('unknown') // no-op, must not throw
  }

  // Auto-start IPC must not move to recording until the renderer acknowledges capture start.
  cleanupRecordingIpc()
  setAutoStartAckTimeoutMsForTest(10)
  const firstWindow = fakeWindow()
  setMainWindow(firstWindow.window)
  handleRendererRecordingReady()
  const firstRequest = {
    eventId: 'ipc-event-1',
    idempotencyKey: 'ipc-key-1',
    startTimeUtc: '2026-06-26T01:00:00.000Z',
    endTimeUtc: '2026-06-26T02:00:00.000Z',
    source: 'auto' as const
  }
  // Task 7 step 2b: the join watcher needs to know whether the start was
  // accepted, so it stays armed (keeps polling) on a refusal.
  assert.equal(sendAutoStartRequest(firstRequest), true, 'accepted start returns true')
  assert.equal(firstWindow.sent.length, 1)
  assert.equal(firstWindow.sent[0].channel, 'recording:auto-start-request')
  assert.equal(getRecordingStateMachine().getState(), 'idle')
  assert.equal(sendAutoStartRequest(firstRequest), false, 'duplicate while pending ack returns false')
  handleRendererRecordingStarted()
  assert.equal(getRecordingStateMachine().getState(), 'recording')
  handleRendererRecordingStopped()
  assert.equal(getRecordingStateMachine().getState(), 'idle')
  assert.equal(sendAutoStartRequest(firstRequest), false, 'completed key: state machine rejects -> false')
  assert.equal(firstWindow.sent.length, 1, 'rejected start sends nothing')

  // If the renderer misses the message, the pending start times out and does not wedge the session.
  sendAutoStartRequest({
    eventId: 'ipc-event-timeout',
    idempotencyKey: 'ipc-key-timeout',
    startTimeUtc: '2026-06-26T01:00:00.000Z',
    endTimeUtc: '2026-06-26T02:00:00.000Z',
    source: 'auto'
  })
  await wait(20)
  assert.equal(getRecordingStateMachine().getState(), 'idle')
  sendAutoStartRequest({
    eventId: 'ipc-event-after-timeout',
    idempotencyKey: 'ipc-key-after-timeout',
    startTimeUtc: '2026-06-26T01:00:00.000Z',
    endTimeUtc: '2026-06-26T02:00:00.000Z',
    source: 'auto'
  })
  assert.equal(firstWindow.sent.at(-1)?.channel, 'recording:auto-start-request')
  handleRendererRecordingStarted()
  handleRendererRecordingStopped()

  // Renderer readiness dispatches an unsent request, not an in-flight one.
  const replayWindow = fakeWindow()
  cleanupRecordingIpc()
  setAutoStartAckTimeoutMsForTest(100)
  setMainWindow(replayWindow.window)
  sendAutoStartRequest({
    eventId: 'ipc-event-replay',
    idempotencyKey: 'ipc-key-replay',
    startTimeUtc: '2026-06-26T01:00:00.000Z',
    endTimeUtc: '2026-06-26T02:00:00.000Z',
    source: 'auto'
  })
  assert.equal(replayWindow.sent.length, 0)
  handleRendererRecordingReady()
  assert.equal(replayWindow.sent.length, 1)
  handleRendererRecordingReady()
  assert.equal(replayWindow.sent.length, 1, 'duplicate ready must not replay a dispatched start')
  handleRendererRecordingStarted()
  assert.equal(getRecordingStateMachine().getState(), 'recording')
  handleRendererRecordingStopped()

  // IN-126: manual Home starts register through the IPC state machine, making
  // the tray controls available while keeping Graph auto-starts blocked.
  cleanupRecordingIpc()
  const manualWindow = fakeWindow()
  setMainWindow(manualWindow.window)
  registerManualRecording({
    eventId: 'manual-ipc-event',
    idempotencyKey: 'manual-ipc-key',
    startTimeUtc: '2026-06-26T02:00:00.000Z',
    endTimeUtc: '2026-06-26T10:00:00.000Z',
    source: 'manual',
    title: 'Manual client meeting'
  })
  assert.equal(getRecordingStateMachine().getActiveRecording()?.source, 'manual')
  assert.deepEqual(getRecordingStateMachine().getActiveRecording()?.metadata, { title: 'Manual client meeting' })
  assert.equal(getRecordingStateMachine().canStartAutoRecording('auto-during-manual'), false)
  handleRendererRecordingStopped()

  // IN-479: an ad-hoc start carries its planned end, so the shared auto-stop,
  // ending-soon reminder, and Extend machinery arm for manual recordings the
  // same way they do for scheduled ones.
  cleanupRecordingIpc()
  const timedManualWindow = fakeWindow()
  setMainWindow(timedManualWindow.window)
  const manualStartMs = Date.now()
  registerManualRecording({
    eventId: 'manual-timed-event',
    idempotencyKey: 'manual-timed-key',
    startTimeUtc: new Date(manualStartMs).toISOString(),
    endTimeUtc: new Date(manualStartMs + 30 * 60_000).toISOString(),
    source: 'manual',
    title: 'Ad-hoc catchup'
  })
  assert.equal(hasExtendableRecording(), true, 'IN-479: a timed manual recording is extendable')
  assert.ok(
    getRecordingStateMachine().getActiveRecording()?.startedAtUtc,
    'IN-479: a manual start stamps startedAtUtc (capture is already running)'
  )
  const extendedManual = extendAutoStop()
  assert.ok(extendedManual, 'IN-479: Extend applies to a manual recording')
  assert.equal(
    Date.parse(extendedManual!.endTimeUtc),
    manualStartMs + 40 * 60_000,
    'IN-479: Extend pushes the planned end out by 10 minutes'
  )
  handleRendererRecordingStopped()
  assert.equal(hasExtendableRecording(), false, 'IN-479: stop disarms the manual auto-stop')

  // Every automatic stop must survive failure without losing its identity or
  // delivery decision, including scheduled/calendar stops.
  for (const trigger of ['prompt', 'calendar', 'join'] as const) {
    cleanupRecordingIpc()
    const promptWindow = fakeWindow()
    setMainWindow(promptWindow.window)
    setAutoStopRetryMsForTest(25)
    handleRendererRecordingReady()
    const request = {
      eventId: trigger + '-review-event', idempotencyKey: trigger === 'prompt' ? 'teams-prompt-review' : trigger + '-review-key',
      startTimeUtc: new Date().toISOString(),
      endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'auto' as const, trigger,
      metadata: trigger === 'prompt' ? { promptedTeamsCall: { nonce: 'review', observedStartUtc: new Date().toISOString() } } : undefined
    }
    assert.equal(sendAutoStartRequest(request), true)
    handleRendererRecordingStarted()
    sendAutoStopRequest({ reason: trigger === 'join' ? 'grace_expired' : 'call_ended' })
    const stopCount = () => promptWindow.sent.filter((entry) => entry.channel === 'recording:auto-stop-request').length
    assert.equal(stopCount(), 1)
    assert.equal((promptWindow.sent.find(entry => entry.channel === 'recording:auto-stop-request')!.data as { deliver: boolean }).deliver, trigger !== 'join')
    handleRendererStopFailed('synthetic stop failure')
    assert.equal(getRecordingStateMachine().getActiveRecording()?.idempotencyKey, request.idempotencyKey)
    await waitUntil(trigger + ' stop retry after failure', () => stopCount() > 1)
    const repeated = promptWindow.sent.filter((entry) => entry.channel === 'recording:auto-stop-request')
    assert.deepEqual(repeated[1].data, repeated[0].data, 'retry preserves the exact original stop payload')
    assert.equal(handleRendererCaptureEnded('stale-key'), false)
    assert.equal(getRecordingStateMachine().getState(), 'recording')
    assert.equal(handleRendererCaptureEnded(request.idempotencyKey), true)
    assert.equal(handleRendererCaptureEnded(request.idempotencyKey), false, 'duplicate is harmless')
    assert.equal(getRecordingStateMachine().getState(), 'processing', 'capture ends before upload settles')
    assert.equal(getRecordingStateMachine().getActiveRecording(), null)
    assert.equal(getRecordingStateMachine().canStartAutoRecording('another-key'), false, 'no overlap during finalization')
    const afterAck = stopCount()
    sendAutoStopRequest()
    await wait(55)
    assert.equal(stopCount(), afterAck, 'capture ACK cancels retries and blocks new stop requests')
    handleRendererRecordingStopped({ recordingKey: 'stale-key' })
    assert.equal(getRecordingStateMachine().getState(), 'processing')
    handleRendererRecordingStopped({ recordingKey: request.idempotencyKey, discarded: trigger === 'join' })
    assert.equal(getRecordingStateMachine().getState(), 'idle')
    assert.equal(getRecordingStateMachine().canStartAutoRecording(request.idempotencyKey), trigger === 'join')
    cleanupRecordingIpc()
  }

  {
    const fixture = fakeWindow()
    setMainWindow(fixture.window)
    handleRendererRecordingReady()
    const request = {
      eventId: 'renderer-lost', idempotencyKey: 'renderer-lost-key',
      startTimeUtc: new Date().toISOString(), endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'auto' as const, trigger: 'prompt' as const
    }
    assert.ok(sendAutoStartRequest(request))
    const firstAttempt = (fixture.sent.at(-1)!.data as { attemptId: string }).attemptId
    assert.ok(firstAttempt)
    assert.equal(validatePendingAutoStart(request.idempotencyKey, () => true), false, 'logical key is not an attempt')
    assert.equal(validatePendingAutoStart(firstAttempt, () => true), true)
    assert.equal(validatePendingAutoStart(firstAttempt, () => false), false, 'consent can expire during media setup')
    assert.equal(validatePendingAutoStart(firstAttempt, () => true), false, 'a vetoed request must never revive')
    assert.ok(sendAutoStartRequest(request))
    handleRendererRecordingStarted()
    assert.ok(handleRendererCaptureEnded(request.idempotencyKey))
    assert.equal(getRecordingStateMachine().getState(), 'processing')
    assert.equal(handleRecordingRendererLost(), true, 'abandoned finalization must release the gate')
    assert.equal(getRecordingStateMachine().getState(), 'idle')
    assert.equal(getRecordingStateMachine().canStartAutoRecording(request.idempotencyKey), false, 'without proof of discard, never re-arm the old key')
    handleRendererRecordingReady()
    assert.ok(sendAutoStartRequest({ ...request, idempotencyKey: 'fresh-key' }))
    handleRendererRecordingStarted()
    assert.equal(handleRendererRecordingStopped({ recordingKey: request.idempotencyKey, discarded: true }), false)
    assert.equal(getRecordingStateMachine().getActiveRecording()?.idempotencyKey, 'fresh-key')
    cleanupRecordingIpc()
  }

  // If the old document validated the attempt, it may already have posted a draft.
  {
    cleanupRecordingIpc()
    const fixture = fakeWindow()
    setMainWindow(fixture.window)
    handleRendererRecordingReady()
    const request = {
      eventId: 'interrupted-start', idempotencyKey: 'interrupted-start-key',
      startTimeUtc: new Date().toISOString(), endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'auto' as const, trigger: 'calendar' as const
    }
    assert.ok(sendAutoStartRequest(request))
    const old = (fixture.sent.at(-1)!.data as { attemptId: string }).attemptId
    assert.ok(validatePendingAutoStart(old, () => true))
    assert.equal(handleRecordingRendererLost(), true, 'pre-ACK crash asks the window to recover')
    assert.equal(handleRecordingRendererLost(), false, 'replacement without an attempt must not loop')
    handleRendererRecordingReady()
    assert.equal(fixture.sent.length, 1, 'no second draft attempt after reload')
    assert.equal(sendAutoStartRequest(request), false, 'do not redispatch a claimed key')
    const oldManual = issueManualStartAttempt()!
    assert.ok(validateManualStartAttempt(oldManual))
    handleRecordingRendererLost()
    handleRendererRecordingReady()
    const newManual = issueManualStartAttempt()!
    assert.notEqual(newManual, oldManual)
    releaseManualStartAttempt(oldManual)
    assert.equal(validateManualStartAttempt(oldManual), false)
    assert.ok(validateManualStartAttempt(newManual))
    releaseManualStartAttempt(newManual)
    assert.ok(sendAutoStartRequest({ ...request, idempotencyKey: 'independent-key' }))
    assert.equal(validatePendingAutoStart(old, () => false), false, 'late failure cannot cancel the new dispatch')
    assert.equal(validatePendingAutoStart(old, () => true), false, 'late success cannot confirm the new dispatch')
    assert.ok(validatePendingAutoStart((fixture.sent.at(-1)!.data as { attemptId: string }).attemptId, () => true))
    cleanupRecordingIpc()
  }

  // A refused start's draft is not reused by the retry that follows it.
  {
    const fixture = fakeWindow()
    setMainWindow(fixture.window)
    handleRendererRecordingReady()
    const request = {
      eventId: 'draft-retry', idempotencyKey: 'draft-retry-key',
      startTimeUtc: new Date().toISOString(), endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'auto' as const, trigger: 'join' as const
    }
    let posts = 0
    const create = async () => ({ ok: true, status: 201, body: { id: `draft-${++posts}` } })
    const dispatch = () => {
      assert.ok(sendAutoStartRequest(request))
      return (fixture.sent.at(-1)!.data as { attemptId: string }).attemptId
    }
    try {
      const first = dispatch()
      assert.equal(requestAutoStartDraft(first, 'owner', create), null, 'must claim before posting')
      assert.ok(validatePendingAutoStart(first, () => true))
      const original = requestAutoStartDraft(first, 'owner', create)
      assert.ok(original)
      assert.equal(requestAutoStartDraft(first, 'another-owner', create), null)
      assert.equal(validatePendingAutoStart(first, () => false), false)
      assert.equal(handleRecordingRendererLost(), false, 'no active attempt during this reload')
      handleRendererRecordingReady()
      const retry = dispatch()
      assert.ok(validatePendingAutoStart(retry, () => true))
      assert.equal(requestAutoStartDraft(first, 'owner', create), null, 'stale attempt cannot access its draft')
      // The refused attempt's draft is deleted by the renderer, so the retry
      // must POST a fresh one rather than reviving a dead meeting id.
      assert.deepEqual((await requestAutoStartDraft(retry, 'owner', create))?.body, { id: 'draft-2' })
      assert.equal(posts, 2)
      assert.notEqual(await original, undefined)
      handleRendererRecordingStarted()
      assert.equal(handleRendererRecordingStopped({ recordingKey: request.idempotencyKey, discarded: true }), true)
      const afterDiscard = dispatch()
      assert.ok(validatePendingAutoStart(afterDiscard, () => true))
      assert.deepEqual((await requestAutoStartDraft(afterDiscard, 'owner', create))?.body, { id: 'draft-3' })
    } finally { cleanupRecordingIpc() }
  }

  // Losing the document before capture-ended must not leave a Stop retry or
  // accept a late discard as proof that this session should record again.
  {
    const fixture = fakeWindow()
    setMainWindow(fixture.window)
    handleRendererRecordingReady()
    setAutoStopRetryMsForTest(25)
    const request = {
      eventId: 'active-renderer-lost', idempotencyKey: 'active-renderer-lost-key',
      startTimeUtc: new Date().toISOString(), endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'auto' as const, trigger: 'join' as const
    }
    try {
      assert.ok(sendAutoStartRequest(request))
      handleRendererRecordingStarted()
      sendAutoStopRequest({ reason: 'grace_expired' })
      const stopCount = () => fixture.sent.filter(entry => entry.channel === 'recording:auto-stop-request').length
      assert.equal(stopCount(), 1)
      assert.equal(handleRecordingRendererLost(), true, 'active capture abandonment must release the gate')
      assert.equal(handleRecordingRendererLost(), false, 'duplicate loss is harmless')
      assert.equal(getRecordingStateMachine().getState(), 'idle')
      assert.equal(getRecordingStateMachine().canStartAutoRecording(request.idempotencyKey), false)
      assert.equal(handleRendererCaptureEnded(request.idempotencyKey), false)
      handleRendererRecordingReady()
      assert.ok(sendAutoStartRequest({ ...request, idempotencyKey: 'after-loss-key' }))
      handleRendererRecordingStarted()
      assert.equal(handleRendererRecordingStopped({ recordingKey: request.idempotencyKey, discarded: true }), false)
      await wait(55)
      assert.equal(stopCount(), 1, 'abandoned stop is not sent to the new renderer')
      assert.equal(getRecordingStateMachine().getActiveRecording()?.idempotencyKey, 'after-loss-key')
    } finally { cleanupRecordingIpc() }
  }

  // The ACK budget must not outlive the renderer's own startup work: a draft
  // POST may take up to 30 s, and timing out behind it must not lose the
  // meeting for the rest of the session.
  {
    const fixture = fakeWindow()
    setMainWindow(fixture.window)
    handleRendererRecordingReady()
    setAutoStartAckTimeoutMsForTest(30)
    const request = {
      eventId: 'slow-draft', idempotencyKey: 'slow-draft-key',
      startTimeUtc: new Date().toISOString(), endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'auto' as const, trigger: 'calendar' as const
    }
    assert.ok(sendAutoStartRequest(request))
    const attempt = (fixture.sent.at(-1)!.data as { attemptId: string }).attemptId
    assert.ok(validatePendingAutoStart(attempt, () => true), 'renderer claimed the start')
    await wait(45)
    assert.equal(hasPendingAutoStart(), false, 'the stale attempt is released')
    assert.equal(validatePendingAutoStart(attempt, () => true), false, 'and cannot be revived')
    // The retry must POST again: the timed-out attempt's draft may have been
    // created and deleted, so its cached response is no longer usable.
    assert.equal(
      sendAutoStartRequest(request),
      true,
      'the same meeting can be started again after an ACK timeout'
    )
    const retry = (fixture.sent.at(-1)!.data as { attemptId: string }).attemptId
    assert.ok(validatePendingAutoStart(retry, () => true))
    let posts = 0
    await requestAutoStartDraft(retry, 'owner', async () => {
      posts += 1
      return { ok: true, status: 201, body: { id: `draft-${posts}` } }
    })
    assert.equal(posts, 1, 'a retry after an ACK timeout does not reuse the old cached draft')
    cleanupRecordingIpc()
  }

  // A synchronous send failure must remain retryable, not escape a timer/IPC callback.
  {
    cleanupRecordingIpc()
    const fixture = fakeWindow()
    setMainWindow(fixture.window)
    setAutoStopRetryMsForTest(25)
    handleRendererRecordingReady()
    const request = {
      eventId: 'scheduled-send-failure', idempotencyKey: 'scheduled-send-failure-key',
      startTimeUtc: new Date().toISOString(),
      endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'auto' as const, trigger: 'calendar' as const
    }
    sendAutoStartRequest(request)
    handleRendererRecordingStarted()
    const send = fixture.window.webContents.send
    fixture.window.webContents.send = () => { throw new Error('fixture renderer temporarily unavailable') }
    try {
      assert.doesNotThrow(() => sendAutoStopRequest(), 'failed IPC send must not lose the pending stop')
      assert.equal(getRecordingStateMachine().getState(), 'recording')
      fixture.window.webContents.send = send
      await waitUntil('automatic stop retries after IPC send failure', () => fixture.sent.some(entry => entry.channel === 'recording:auto-stop-request'))
      handleRendererRecordingStopped()
    } finally { fixture.window.webContents.send = send; cleanupRecordingIpc() }
  }

  // Join-triggered recording, spec J4 (Task 7): the auto-stop carries a
  // reason; a `grace_expired` stop shortly after a join-triggered start is a
  // false start -> `deliver: false`, the key is forgotten (re-armed) and the
  // join watcher is told so it can go back to polling. Every other reason and
  // every other trigger delivers and stays blocked.
  {
    const discarded: string[] = []
    const started: string[] = []
    const startFailed: string[] = []
    configureJoinWatchHooks({
      onRecordingDiscarded: (key) => discarded.push(key),
      onRecordingStarted: (key) => started.push(key),
      onRecordingStartFailed: (key) => startFailed.push(key)
    })
    // Capture `[recording] discard confirmation mismatch` warns: main's
    // send-time decision and the renderer's report can disagree, and the
    // renderer wins — but loudly.
    const mismatchWarns: unknown[] = []
    const log = logger()
    // Hooks run once per transport; count the console one only.
    const warnHook: (typeof log.hooks)[number] = (message, _transport, transportName) => {
      if (
        transportName === 'console' &&
        message.level === 'warn' &&
        message.data[0] === '[recording] discard confirmation mismatch'
      ) {
        mismatchWarns.push(message.data[1])
      }
      return message
    }
    log.hooks.push(warnHook)
    const joinRequest = (key: string, trigger: 'join' | 'calendar', startOffsetMs = 60_000) => ({
      eventId: `${key}-event`,
      idempotencyKey: key,
      // Scheduled start 1 min out (default) and a start "now": inside J4's
      // start+2min / <5min window, so only the reason/trigger decide the
      // outcome. A negative offset puts the stop outside the window.
      startTimeUtc: new Date(Date.now() + startOffsetMs).toISOString(),
      endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'auto' as const,
      trigger
    })
    const lastAutoStop = (sent: { channel: string; data: unknown }[]): unknown => {
      const msg = sent.at(-1)
      assert.equal(msg?.channel, 'recording:auto-stop-request')
      return msg?.data
    }

    // (ii) join + grace_expired -> discard, re-arm, hook fired.
    cleanupRecordingIpc()
    const joinWindow = fakeWindow()
    setMainWindow(joinWindow.window)
    handleRendererRecordingReady()
    assert.equal(sendAutoStartRequest(joinRequest('join-discard-key', 'join')), true)
    handleRendererRecordingStarted()
    // (vi) the renderer ack fires onRecordingStarted with the key.
    assert.deepEqual(started, ['join-discard-key'], 'ack fires onRecordingStarted')
    assert.ok(getRecordingStateMachine().getActiveRecording()?.startedAtUtc, 'ack stamps startedAtUtc')
    assert.equal(getRecordingStateMachine().getActiveRecording()?.trigger, 'join')
    sendAutoStopRequest({ reason: 'grace_expired' })
    assert.deepEqual(lastAutoStop(joinWindow.sent), {
      eventId: 'join-discard-key-event',
      idempotencyKey: 'join-discard-key',
      deliver: false
    })
    assert.deepEqual(discarded, [], 'hook waits for the renderer to confirm the stop')
    // The renderer reports what it actually did; only its `discarded: true`
    // re-arms (a coalesced in-flight upload may have delivered instead).
    handleRendererRecordingStopped({ discarded: true })
    assert.equal(getRecordingStateMachine().getState(), 'idle')
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-discard-key'), true, 'false start re-arms the key')
    assert.deepEqual(discarded, ['join-discard-key'], 'onRecordingDiscarded fired with the key')
    assert.deepEqual(mismatchWarns, [], 'renderer agreed with main: no mismatch warn')
    // A later join really can start it again (J4 "re-armed").
    assert.equal(sendAutoStartRequest(joinRequest('join-discard-key', 'join')), true, 're-armed key starts again')
    handleRendererRecordingStarted()
    assert.deepEqual(started, ['join-discard-key', 'join-discard-key'])

    // (iii) join + upload_now (human override) -> deliver, stays blocked, no hook.
    sendAutoStopRequest({ reason: 'upload_now' })
    assert.deepEqual(lastAutoStop(joinWindow.sent), {
      eventId: 'join-discard-key-event',
      idempotencyKey: 'join-discard-key',
      deliver: true
    })
    handleRendererRecordingStopped()
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-discard-key'), false, 'upload_now keeps the key blocked')
    assert.deepEqual(discarded, ['join-discard-key'], 'no discard hook for a delivered stop')

    // (iv) default reason (scheduled end) -> deliver.
    assert.equal(sendAutoStartRequest(joinRequest('join-sched-key', 'join')), true)
    handleRendererRecordingStarted()
    sendAutoStopRequest()
    assert.deepEqual(lastAutoStop(joinWindow.sent), {
      eventId: 'join-sched-key-event',
      idempotencyKey: 'join-sched-key',
      deliver: true
    })
    handleRendererRecordingStopped()
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-sched-key'), false)
    assert.deepEqual(discarded, ['join-discard-key'])

    // (v) calendar trigger + grace_expired -> deliver (never discarded).
    assert.equal(sendAutoStartRequest(joinRequest('cal-key', 'calendar')), true)
    handleRendererRecordingStarted()
    sendAutoStopRequest({ reason: 'grace_expired' })
    assert.deepEqual(lastAutoStop(joinWindow.sent), {
      eventId: 'cal-key-event',
      idempotencyKey: 'cal-key',
      deliver: true
    })
    handleRendererRecordingStopped()
    assert.equal(getRecordingStateMachine().canStartAutoRecording('cal-key'), false)
    assert.deepEqual(discarded, ['join-discard-key'])

    // (v-b) join + grace_expired but OUTSIDE the J4 window (scheduled start
    // 3 min ago) -> deliver. Pins that scheduledStartUtc is wired from the
    // active recording's startTimeUtc, not the ack time.
    assert.equal(sendAutoStartRequest(joinRequest('join-late-key', 'join', -3 * 60_000)), true)
    handleRendererRecordingStarted()
    sendAutoStopRequest({ reason: 'grace_expired' })
    assert.deepEqual(lastAutoStop(joinWindow.sent), {
      eventId: 'join-late-key-event',
      idempotencyKey: 'join-late-key',
      deliver: true
    })
    handleRendererRecordingStopped()
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-late-key'), false)
    assert.deepEqual(discarded, ['join-discard-key'])

    // Mismatch A: main asked for a discard, but the renderer delivered (e.g. a
    // user Stop during grace was already uploading and coalesced the discard).
    // The renderer wins: key stays blocked, no re-arm, warn logged.
    for (const ack of [undefined, { discarded: false }]) {
      const key = ack ? 'join-mismatch-a2-key' : 'join-mismatch-a1-key'
      assert.equal(sendAutoStartRequest(joinRequest(key, 'join')), true)
      handleRendererRecordingStarted()
      sendAutoStopRequest({ reason: 'grace_expired' })
      assert.deepEqual(lastAutoStop(joinWindow.sent), { eventId: key + '-event', idempotencyKey: key, deliver: false })
      mismatchWarns.length = 0
      handleRendererRecordingStopped(ack)
      assert.equal(getRecordingStateMachine().canStartAutoRecording(key), false, 'renderer delivered: key stays blocked')
      assert.deepEqual(discarded, ['join-discard-key'], 'renderer delivered: no discard hook')
      assert.deepEqual(mismatchWarns, [{ idempotencyKey: key, expectedDiscard: true, rendererDiscarded: false }])
    }

    // Mismatch B: main expected delivery, but the renderer says it discarded.
    // Follow the renderer: forget + hook, and warn.
    assert.equal(sendAutoStartRequest(joinRequest('join-mismatch-b-key', 'join')), true)
    handleRendererRecordingStarted()
    sendAutoStopRequest({ reason: 'upload_now' })
    assert.deepEqual(lastAutoStop(joinWindow.sent), {
      eventId: 'join-mismatch-b-key-event',
      idempotencyKey: 'join-mismatch-b-key',
      deliver: true
    })
    mismatchWarns.length = 0
    handleRendererRecordingStopped({ discarded: true })
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-mismatch-b-key'), true, 'renderer discarded: re-armed')
    assert.deepEqual(discarded, ['join-discard-key', 'join-mismatch-b-key'], 'renderer discarded: hook fired')
    assert.deepEqual(mismatchWarns, [
      { idempotencyKey: 'join-mismatch-b-key', expectedDiscard: false, rendererDiscarded: true }
    ])
    mismatchWarns.length = 0

    // (vi) a manual start of the same meeting also fires onRecordingStarted so
    // the join watcher stops polling/prompting for it.
    registerManualRecording({
      eventId: 'manual-join-event',
      idempotencyKey: 'manual-join-key',
      startTimeUtc: new Date().toISOString(),
      endTimeUtc: new Date(Date.now() + 3_600_000).toISOString(),
      source: 'manual'
    })
    assert.equal(started.at(-1), 'manual-join-key', 'manual start fires onRecordingStarted')
    handleRendererRecordingStopped()

    // A throwing hook must never break the recording lifecycle.
    configureJoinWatchHooks({
      onRecordingDiscarded: () => {
        throw new Error('hook boom')
      },
      onRecordingStarted: () => {
        throw new Error('hook boom')
      }
    })
    assert.equal(sendAutoStartRequest(joinRequest('join-throw-key', 'join')), true)
    handleRendererRecordingStarted()
    assert.equal(getRecordingStateMachine().getState(), 'recording')
    sendAutoStopRequest({ reason: 'grace_expired' })
    handleRendererRecordingStopped({ discarded: true })
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-throw-key'), true)

    // onRecordingStartFailed (Task 7 review): the watcher must learn that a
    // start it believed accepted never became a recording, so it can re-arm.
    configureJoinWatchHooks({
      onRecordingDiscarded: (key) => discarded.push(key),
      onRecordingStarted: (key) => started.push(key),
      onRecordingStartFailed: (key) => startFailed.push(key)
    })
    cleanupRecordingIpc()
    setAutoStartAckTimeoutMsForTest(10)
    const failWindow = fakeWindow()
    setMainWindow(failWindow.window)
    handleRendererRecordingReady()
    // (a) renderer never acks -> ack timeout fires the hook; key is startable.
    assert.equal(sendAutoStartRequest(joinRequest('join-ack-timeout-key', 'join')), true)
    await waitUntil('ack-timeout start-failed hook', () => startFailed.includes('join-ack-timeout-key'))
    assert.deepEqual(startFailed, ['join-ack-timeout-key'])
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-ack-timeout-key'), true)
    // (b) renderer errors BEFORE acking the start -> hook fires; key startable.
    setAutoStartAckTimeoutMsForTest(10_000)
    assert.equal(sendAutoStartRequest(joinRequest('join-prestart-error-key', 'join')), true)
    handleRendererRecordingError('capture failed to start')
    assert.deepEqual(startFailed, ['join-ack-timeout-key', 'join-prestart-error-key'])
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-prestart-error-key'), true)
    assert.equal(getRecordingStateMachine().getState(), 'idle')
    // (c) renderer errors AFTER the start was acked -> NOT a start failure.
    assert.equal(sendAutoStartRequest(joinRequest('join-poststart-error-key', 'join')), true)
    handleRendererRecordingStarted()
    assert.equal(started.at(-1), 'join-poststart-error-key')
    handleRendererRecordingError('capture died mid-meeting')
    assert.deepEqual(startFailed, ['join-ack-timeout-key', 'join-prestart-error-key'], 'post-start error is not a start failure')
    assert.equal(getRecordingStateMachine().canStartAutoRecording('join-poststart-error-key'), false, 'errored recording stays completed')

    log.hooks.splice(log.hooks.indexOf(warnHook), 1)
    configureJoinWatchHooks(null)
  }

  // IN-120: tray commands are forwarded to the active renderer only; the
  // automatic recording lifecycle retains ownership of start and stop state.
  cleanupRecordingIpc()
  const controlWindow = fakeWindow()
  setMainWindow(controlWindow.window)
  sendTrayRecordingControl('pause')
  sendTrayRecordingControl('resume')
  sendTrayRecordingControl('stop')
  assert.deepEqual(controlWindow.sent, [
    { channel: 'recording:tray-control', data: { action: 'pause' } },
    { channel: 'recording:tray-control', data: { action: 'resume' } },
    { channel: 'recording:tray-control', data: { action: 'stop' } }
  ])
  cleanupRecordingIpc()

  const runtimeDir = await mkdtemp(join(tmpdir(), 'notetaker-graph-fixtures-'))
  try {
    const skipped = await syncGraphDetectionOnce({
      statePath: join(runtimeDir, 'skipped.json'),
      getAccessToken: async () => null,
      getSignedInEmail: () => signedInEmail,
      logger: { info: () => undefined, warn: () => undefined },
      now: () => now
    })
    assert.equal(skipped.status, 'skipped_no_token')
    assert.equal(skipped.decisions.length, 0)

    const synced = await syncGraphDetectionOnce({
      statePath: join(runtimeDir, 'synced.json'),
      getAccessToken: async () => 'redacted-token',
      getSignedInEmail: () => signedInEmail,
      logger: { info: () => undefined, warn: () => undefined },
      now: () => now,
      clientFactory: () => ({
        fetchCalendarView: async () => ({ value: [baseEvent({ id: 'runtime-eligible' })] }),
        fetchDeltaLink: async () => ({ value: [] })
      })
    })
    assert.equal(synced.status, 'success')
    assert.equal(synced.decisions.length, 1)
    assert.equal(synced.state.decisions['runtime-eligible:2026-06-26T01:00:00.000Z'].autoRecordEligible, true)

    // Verify onAutoRecordEligible callback is invoked (IN-66)
    let callbackDecisions: typeof synced.decisions = []
    const callbackRuntime = startGraphDetectionRuntime({
      statePath: join(runtimeDir, 'callback.json'),
      getAccessToken: async () => 'redacted-token',
      getSignedInEmail: () => signedInEmail,
      logger: { info: () => undefined, warn: () => undefined },
      now: () => now,
      clientFactory: () => ({
        fetchCalendarView: async () => ({ value: [baseEvent({ id: 'callback-eligible' })] }),
        fetchDeltaLink: async () => ({ value: [] })
      }),
      onAutoRecordEligible: (decisions) => {
        callbackDecisions = decisions
      }
    })
    // Wait for startup sync to complete and call the callback
    await new Promise((resolve) => setTimeout(resolve, 30))
    callbackRuntime.stopPolling()
    assert.equal(callbackDecisions.length, 1)
    assert.equal(callbackDecisions[0].autoRecordEligible, true)

    // A process restart must rebuild discovery watches from a complete future
    // calendar snapshot even when the persisted Graph scheduler already has a
    // delta cursor. v2.0.26 introduced a fresh registrar state beside an old
    // scheduler cursor, so unchanged upcoming meetings were invisible.
    const bootstrapPath = join(runtimeDir, 'bootstrap.json')
    await writeGraphSchedulerState(bootstrapPath, {
      ...EMPTY_GRAPH_SCHEDULER_STATE,
      deltaLink: 'https://graph.microsoft.com/delta/existing-cursor',
      decisions: {}
    })
    let fullFetches = 0
    let deltaFetches = 0
    // Consumers of onSyncCompleted must be told whether the sync was a full
    // snapshot or a delta: the join watcher's vanish-disarm (a tracked meeting
    // absent from the decisions = cancelled) is only sound on a full snapshot,
    // because a delta carries changed events only.
    const snapshotFlags: boolean[] = []
    const bootstrapRuntime = startGraphDetectionRuntime({
      statePath: bootstrapPath,
      getAccessToken: async () => 'redacted-token',
      getSignedInEmail: () => signedInEmail,
      logger: { info: () => undefined, warn: () => undefined },
      now: () => now,
      onSyncCompleted: (_decisions, meta) => {
        snapshotFlags.push(meta.fullSnapshot)
      },
      clientFactory: () => ({
        fetchCalendarView: async () => {
          fullFetches += 1
          return {
            value: [baseEvent({ id: 'bootstrap-upcoming' })],
            '@odata.deltaLink': 'https://graph.microsoft.com/delta/refreshed-cursor'
          }
        },
        fetchDeltaLink: async () => {
          deltaFetches += 1
          return { value: [] }
        }
      })
    })
    await waitUntil('full startup calendar bootstrap', () => fullFetches === 1)
    bootstrapRuntime.stopPolling()
    await bootstrapRuntime.syncNow()
    assert.equal(fullFetches, 1, 'only the first successful process sync should force a full snapshot')
    assert.equal(deltaFetches, 1, 'later syncs should resume from the refreshed delta cursor')
    assert.deepEqual(
      snapshotFlags,
      [true, false],
      'onSyncCompleted meta.fullSnapshot must be true for the forced full snapshot and false for the delta sync'
    )

    await bootstrapRuntime.syncNow({ forceFullSnapshot: true })
    assert.equal(fullFetches, 2, 'readiness/account invalidation must be able to rebuild a complete calendar')
    assert.equal(deltaFetches, 1)
    assert.deepEqual(snapshotFlags, [true, false, true])

    // Discovery reconciliation owns watcher registration and must finish
    // before an eligible meeting can start recording. Otherwise the recorder
    // checks hasActiveWatch while registration is still in flight and falls
    // back to the original too-late register mode.
    const callbackOrder: string[] = []
    const orderedRuntime = startGraphDetectionRuntime({
      statePath: join(runtimeDir, 'ordered-callbacks.json'),
      getAccessToken: async () => 'redacted-token',
      getSignedInEmail: () => signedInEmail,
      logger: { info: () => undefined, warn: () => undefined },
      now: () => now,
      clientFactory: () => ({
        fetchCalendarView: async () => ({ value: [baseEvent({ id: 'ordered-eligible' })] }),
        fetchDeltaLink: async () => ({ value: [] })
      }),
      onSyncCompleted: async () => {
        callbackOrder.push('watch-start')
        await wait(20)
        callbackOrder.push('watch-ready')
      },
      onAutoRecordEligible: () => {
        callbackOrder.push('auto-record')
      }
    })
    await waitUntil('ordered discovery callbacks', () => callbackOrder.includes('auto-record'))
    orderedRuntime.stopPolling()
    assert.deepEqual(
      callbackOrder,
      ['watch-start', 'watch-ready', 'auto-record'],
      'auto-record eligibility must wait for discovery-watch reconciliation'
    )

    // Startup can finish `skipped_stale` if account identity appears while
    // Graph is fetching. Renderer readiness then supplies a valid full refresh;
    // that success must also start recurring polls before prompt data ages out.
    let refreshStatus: 'skipped_stale' | 'success' = 'skipped_stale'
    let resumedPolls = 0
    const readinessRuntime = {
      syncNow: async (opts?: { forceFullSnapshot?: boolean }) => {
        assert.equal(opts?.forceFullSnapshot, true)
        return { status: refreshStatus, state: EMPTY_GRAPH_SCHEDULER_STATE, decisions: [] }
      },
      startPolling: () => { resumedPolls++ },
      stopPolling: () => undefined,
      scheduleResumeSync: () => undefined
    }
    await refreshGraphCalendarAndResumePolling(readinessRuntime)
    assert.equal(resumedPolls, 0, 'stale refresh must not start polling')
    refreshStatus = 'success'
    await refreshGraphCalendarAndResumePolling(readinessRuntime)
    assert.equal(resumedPolls, 1, 'successful readiness refresh resumes polling')

    // Polling lifecycle: start/stop/resume API surface
    const pollRuntime = startGraphDetectionRuntime({
      statePath: join(runtimeDir, 'poll.json'),
      getAccessToken: async () => null,
      getSignedInEmail: () => signedInEmail,
      logger: { info: () => undefined, warn: () => undefined },
      now: () => now
    })
    assert.equal(typeof pollRuntime.syncNow, 'function')
    assert.equal(typeof pollRuntime.startPolling, 'function')
    assert.equal(typeof pollRuntime.stopPolling, 'function')
    assert.equal(typeof pollRuntime.scheduleResumeSync, 'function')

    // start/stop shouldn't throw
    pollRuntime.startPolling(100)
    pollRuntime.stopPolling()
    pollRuntime.startPolling()
    pollRuntime.stopPolling()

    // scheduleResumeSync should trigger a sync after debounce
    let resumeSynced = false
    const resumeRuntime = startGraphDetectionRuntime({
      statePath: join(runtimeDir, 'resume.json'),
      getAccessToken: async () => 'redacted-token',
      getSignedInEmail: () => signedInEmail,
      logger: {
        info: (msg: string) => { if (msg === '[graph] resume sync finished') resumeSynced = true },
        warn: () => undefined
      },
      now: () => now,
      resumeDebounceMs: 0,
      clientFactory: () => ({
        fetchCalendarView: async () => ({ value: [] }),
        fetchDeltaLink: async () => ({ value: [] })
      })
    })
    // Wait for startup sync to complete (it auto-starts polling on success)
    await new Promise((resolve) => setTimeout(resolve, 30))
    resumeRuntime.stopPolling()
    resumeRuntime.scheduleResumeSync()
    // Wait for the debounced resume sync to finish. Poll the observable
    // condition instead of assuming a fixed 30ms scheduler window.
    await waitUntil('resume sync', () => resumeSynced)
    resumeRuntime.stopPolling()
    assert.equal(resumeSynced, true)
  } finally {
    await rm(runtimeDir, { recursive: true, force: true })
  }

  // Scheduler-state store: a corrupt or malformed file is a rebuildable cache
  // and must reset to empty, never throw (a whitespace-only file in the field
  // crashed every sync via an unhandled SyntaxError).
  const storeDir = await mkdtemp(join(tmpdir(), 'graph-store-'))
  try {
    const { writeFile } = await import('node:fs/promises')
    const statePath = join(storeDir, 'scheduler-state.json')

    assert.deepEqual(await readGraphSchedulerState(statePath), EMPTY_GRAPH_SCHEDULER_STATE)

    for (const corrupt of ['          ', '', '{"decisions": {', 'null', '[]', '"text"', '{"decisions": []}']) {
      await writeFile(statePath, corrupt, 'utf8')
      const recovered = await readGraphSchedulerState(statePath)
      assert.deepEqual(
        recovered.decisions,
        {},
        `corrupt state ${JSON.stringify(corrupt)} should reset decisions`
      )
    }

    // Round-trip through the atomic write path.
    const state = {
      ...EMPTY_GRAPH_SCHEDULER_STATE,
      lastSuccessfulSyncUtc: '2026-06-26T00:00:00.000Z',
      decisions: {
        evt: { reason: 'eligible', autoRecordEligible: true, updatedAtUtc: '2026-06-26T00:00:00.000Z' }
      }
    }
    await writeGraphSchedulerState(statePath, state)
    assert.deepEqual(await readGraphSchedulerState(statePath), state)
  } finally {
    await rm(storeDir, { recursive: true, force: true })
  }

  console.log('Graph fixture verification passed')
}

void main()
