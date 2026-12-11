import { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Mail,
  Mic,
  Settings,
  Upload,
  Users,
  XCircle
} from 'lucide-react'
import { Spinner } from '@renderer/components/ui/Spinner'
import { Avatar, initialsOf } from '@renderer/components/ui/Avatar'
import { WindowControls } from '@renderer/components/shell/WindowControls'
import { Card } from '@renderer/components/ui/Card'
import {
  AttendeePicker,
  type ManualAttendee
} from '@renderer/components/AttendeePicker'
import { staff as sampleStaff, type BlobStatus, type StaffMember } from '@renderer/data/mock'
import { fetchPeople } from '@renderer/lib/api'
import { categoryLabel } from '@renderer/lib/failureDisplay'
import {
  inviteeNamesLine,
  inviteeQuestion,
  resurfacedSendLaterMessage,
  sendLaterLabel,
  type InviteeCandidate,
  type InviteeDeliveryStatus
} from '../lib/inviteePrompt'
import { useLive } from '@renderer/lib/useLive'

/** A recording interrupted by sleep/crash, recoverable from its spill file (IN-129). */
export interface InterruptedRecording {
  key: string
  title: string
  interruptedAtUtc: string
}

/** A saved capture whose upload never succeeded, resurfaced after restart
 *  (25 Aug 2026). Offered only when the backend still marks the meeting
 *  pending_audio — the server record, not the files, gates the card. */
export interface UnuploadedRecording {
  meetingId: string
  title: string
  savedAtUtc: string
}

// IN-479: every ad-hoc recording carries a planned duration so the
// scheduled-end auto-stop and 5-minute extension reminder arm for it.
export const ADHOC_DURATION_DEFAULT_MINUTES = 30
export const ADHOC_DURATION_MIN_MINUTES = 5
// Matches the legacy fixed 8h placeholder, so no recording can now run
// longer unattended than it could before.
export const ADHOC_DURATION_MAX_MINUTES = 480

/** Parse the duration field: blank/garbage falls back to the default,
 *  anything numeric rounds to whole minutes and clamps to the allowed range. */
export function clampAdhocDurationMinutes(raw: string): number {
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed)) return ADHOC_DURATION_DEFAULT_MINUTES
  return Math.min(
    ADHOC_DURATION_MAX_MINUTES,
    Math.max(ADHOC_DURATION_MIN_MINUTES, Math.round(parsed))
  )
}

/** IN-488: a question, an interrupted delivery or a send-later action that
 *  survived a restart. */
export interface InviteeResurfacedCard {
  meetingId: string
  title: string
  kind: 'pending' | 'send_later' | 'deliver'
  /** Empty for `deliver`: that card asks nothing, it just finishes delivery. */
  candidates: InviteeCandidate[]
  emailedAt: string | null
  inviteeDeliveryStatus: InviteeDeliveryStatus
}

interface HomeProps {
  previewMode?: boolean
  onStartRecording: (title: string, attendees: ManualAttendee[], durationMinutes: number) => void
  onUploadRecording: (title: string, file: File, attendees: ManualAttendee[]) => void
  recordingState?: 'idle' | 'recording' | 'processing'
  interruptedRecordings?: InterruptedRecording[]
  onRecoverInterrupted?: (key: string) => void
  onDiscardInterrupted?: (key: string) => void
  unuploadedRecordings?: UnuploadedRecording[]
  onRetryUnuploaded?: (meetingId: string, title: string) => void
  onDiscardUnuploaded?: (meetingId: string) => void
  postCaptureNotice?: {
    state:
      | 'processing'
      | 'awaiting_invitees'
      | 'emailing'
      | 'ready'
      | 'upload_failed'
      | 'processing_failed'
      | 'email_failed'
    meetingId: string
    title: string
    message: string
    // IN-391 category code for the *_failed states (Task 7b): a real
    // FailureCategory string, null (show the fallback label), or
    // omitted/undefined when the notice isn't actually a failure (e.g. the
    // email-unconfirmed sub-case of 'email_failed' — IN-478).
    errorCode?: string | null
    // IN-488: who is being asked about (awaiting_invitees), or who "Send to N
    // invitees" would reach (ready).
    invitees?: InviteeCandidate[]
  } | null
  onDismissPostCaptureNotice?: () => void
  onRetryPostCapture?: (meetingId: string, title: string) => void
  onAnswerInviteePrompt?: (meetingId: string, approved: boolean) => void
  onSendToInvitees?: (meetingId: string, title: string, count: number) => void
  inviteeCards?: InviteeResurfacedCard[]
  onAnswerInviteeCard?: (meetingId: string, approved: boolean) => void
  onSendInviteeCard?: (meetingId: string) => void
  onDeliverInviteeCard?: (meetingId: string) => void
  onDismissInviteeCard?: (meetingId: string) => void
  blobDeliveryNotices?: {
    status: BlobStatus
    meetingId: string
    title: string
    message: string
    retrying: boolean
    errorCode?: string | null
  }[]
  onDismissBlobDeliveryNotice?: (meetingId: string) => void
  onRetryBlobDelivery?: (meetingId: string, title: string) => void
  /** Settings and the signed-in avatar live in the capture card's top-right
   *  corner: the window keeps no chrome of its own to hold them. */
  onOpenSettings?: () => void
  userName?: string
}

export function HomeScreen({
  previewMode = false,
  onStartRecording,
  onUploadRecording,
  recordingState,
  interruptedRecordings,
  onRecoverInterrupted,
  onDiscardInterrupted,
  unuploadedRecordings,
  onRetryUnuploaded,
  onDiscardUnuploaded,
  postCaptureNotice,
  onDismissPostCaptureNotice,
  onRetryPostCapture,
  onAnswerInviteePrompt,
  onSendToInvitees,
  inviteeCards,
  onAnswerInviteeCard,
  onSendInviteeCard,
  onDeliverInviteeCard,
  onDismissInviteeCard,
  blobDeliveryNotices,
  onDismissBlobDeliveryNotice,
  onRetryBlobDelivery,
  onOpenSettings,
  userName
}: HomeProps): JSX.Element {
  const { data: staff, offline } = useLive(
    previewMode ? async () => sampleStaff : fetchPeople,
    sampleStaff
  )

  return (
    <div className="flex flex-col gap-3">
      {interruptedRecordings?.map((entry) => (
        <InterruptedRecordingNotice
          key={entry.key}
          entry={entry}
          onRecover={onRecoverInterrupted}
          onDiscard={onDiscardInterrupted}
        />
      ))}
      {unuploadedRecordings?.map((entry) => (
        <UnuploadedRecordingNotice
          key={entry.meetingId}
          entry={entry}
          onRetry={onRetryUnuploaded}
          onDiscard={onDiscardUnuploaded}
        />
      ))}
      {inviteeCards?.map((card) => (
        <InviteeResurfacedNotice
          key={card.meetingId}
          card={card}
          onAnswer={onAnswerInviteeCard}
          onSend={onSendInviteeCard}
          onDeliver={onDeliverInviteeCard}
          onDismiss={onDismissInviteeCard}
        />
      ))}
      {/* `processing` stays status-bar only. `emailing` is a card since IN-488
          (Q10): the approved mock-ups draw it between the question and the result. */}
      {postCaptureNotice && postCaptureNotice.state !== 'processing' && (
        <PostCaptureNotice
          notice={postCaptureNotice}
          onDismiss={onDismissPostCaptureNotice}
          onRetry={onRetryPostCapture}
          onAnswerInvitees={onAnswerInviteePrompt}
          onSendToInvitees={onSendToInvitees}
        />
      )}
      {blobDeliveryNotices?.map((notice) => (
        <BlobDeliveryNoticeCard
          key={notice.meetingId}
          notice={notice}
          onDismiss={onDismissBlobDeliveryNotice}
          onRetry={onRetryBlobDelivery}
        />
      ))}
      <CaptureCard
        onStart={onStartRecording}
        onUpload={onUploadRecording}
        recordingActive={recordingState !== undefined && recordingState !== 'idle'}
        people={staff}
        directoryUnavailable={offline}
        onOpenSettings={onOpenSettings}
        userName={userName}
      />
    </div>
  )
}

function BlobDeliveryNoticeCard({
  notice,
  onDismiss,
  onRetry
}: {
  notice: NonNullable<HomeProps['blobDeliveryNotices']>[number]
  onDismiss?: (meetingId: string) => void
  onRetry?: (meetingId: string, title: string) => void
}): JSX.Element {
  const failed = notice.status === 'failed'
  const terminal = notice.status !== 'pending'
  const icon =
    notice.status === 'uploaded' ? (
      <CheckCircle2 size={16} strokeWidth={1.75} />
    ) : failed ? (
      <XCircle size={16} strokeWidth={1.75} />
    ) : (
      <Loader2 size={16} strokeWidth={1.75} />
    )
  const toneClass =
    notice.status === 'uploaded'
      ? '!border-edge-success !bg-bg-success text-content-success'
      : failed
        ? '!border-edge-danger !bg-bg-danger text-content-danger'
        : '!border-edge-info !bg-bg-info text-content-info'

  return (
    <Card className={`!rounded-md !px-3 !py-2.5 ${toneClass}`}>
      <div className="flex items-start gap-2">
        <div className="mt-0.5 shrink-0">{icon}</div>
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="min-w-0 flex-1"
        >
          <div className="truncate text-[13px] font-medium">{notice.title}</div>
          {failed && notice.errorCode !== undefined && (
            <div className="mt-0.5 text-[12px] font-semibold">
              Failed: {categoryLabel(notice.errorCode)}
            </div>
          )}
          <div className="mt-0.5 text-[12px] opacity-90">{notice.message}</div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {(failed || notice.retrying) && onRetry && (
            <button
              type="button"
              disabled={notice.retrying}
              className="rounded-sm border-[0.5px] border-current px-2 py-1 text-[12px] opacity-85 hover:opacity-100 focus:border-brand-blue focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
              onClick={() => onRetry(notice.meetingId, notice.title)}
            >
              {notice.retrying ? 'Retrying…' : 'Retry upload'}
            </button>
          )}
          {terminal && onDismiss && (
            <button
              type="button"
              className="text-[12px] opacity-80 hover:opacity-100 focus:outline-none focus:ring-1 focus:ring-brand-blue"
              onClick={() => onDismiss(notice.meetingId)}
            >
              Dismiss
            </button>
          )}
        </div>
      </div>
    </Card>
  )
}

/** Offer recovery of a recording interrupted by lid-close/sleep/crash (IN-129). */
function InterruptedRecordingNotice({
  entry,
  onRecover,
  onDiscard
}: {
  entry: InterruptedRecording
  onRecover?: (key: string) => void
  onDiscard?: (key: string) => void
}): JSX.Element {
  const interruptedAt = new Date(entry.interruptedAtUtc)
  const when = Number.isNaN(interruptedAt.getTime())
    ? null
    : interruptedAt.toLocaleString('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      })

  return (
    <div className="rounded-md border-[0.5px] border-edge-secondary bg-bg-warning px-3 py-2.5 text-content-warning">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 shrink-0" size={16} strokeWidth={1.75} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium">{entry.title}</div>
          <div className="mt-0.5 text-[12px] opacity-90">
            This recording was interrupted{when ? ` around ${when}` : ''} — likely by sleep or a
            closed laptop. The captured audio was saved and can still be transcribed.
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {onRecover && (
            <button
              type="button"
              className="rounded-sm border-[0.5px] border-current px-2 py-1 text-[12px] opacity-85 hover:opacity-100"
              onClick={() => onRecover(entry.key)}
            >
              Upload for transcription
            </button>
          )}
          {onDiscard && (
            <button
              type="button"
              className="text-[12px] opacity-80 hover:opacity-100"
              onClick={() => onDiscard(entry.key)}
            >
              Discard
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function UnuploadedRecordingNotice({
  entry,
  onRetry,
  onDiscard
}: {
  entry: UnuploadedRecording
  onRetry?: (meetingId: string, title: string) => void
  onDiscard?: (meetingId: string) => void
}): JSX.Element {
  const savedAt = new Date(entry.savedAtUtc)
  const when = Number.isNaN(savedAt.getTime())
    ? null
    : savedAt.toLocaleString('en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      })

  return (
    <div className="rounded-md border-[0.5px] border-edge-secondary bg-bg-warning px-3 py-2.5 text-content-warning">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 shrink-0" size={16} strokeWidth={1.75} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium">{entry.title}</div>
          <div className="mt-0.5 text-[12px] opacity-90">
            This meeting was recorded but never uploaded{when ? ` (saved ${when})` : ''}. The
            audio is safe on this computer and can still be transcribed.
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {onRetry && (
            <button
              type="button"
              className="rounded-sm border-[0.5px] border-current px-2 py-1 text-[12px] opacity-85 hover:opacity-100"
              onClick={() => onRetry(entry.meetingId, entry.title)}
            >
              Upload for transcription
            </button>
          )}
          {onDiscard && (
            <button
              type="button"
              className="text-[12px] opacity-80 hover:opacity-100"
              onClick={() => onDiscard(entry.meetingId)}
            >
              Discard
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function InviteeResurfacedNotice({
  card,
  onAnswer,
  onSend,
  onDeliver,
  onDismiss
}: {
  card: InviteeResurfacedCard
  onAnswer?: (meetingId: string, approved: boolean) => void
  onSend?: (meetingId: string) => void
  onDeliver?: (meetingId: string) => void
  onDismiss?: (meetingId: string) => void
}): JSX.Element {
  const pending = card.kind === 'pending'
  const deliver = card.kind === 'deliver'
  // Both unfinished states are the info tone; only send-later reports success.
  const unfinished = pending || deliver
  const namesLine = pending ? inviteeNamesLine(card.candidates) : null
  const toneClass = unfinished
    ? 'border-edge-info bg-bg-info text-content-info'
    : 'border-edge-success bg-bg-success text-content-success'
  const buttonClass =
    'rounded-sm border-[0.5px] border-current px-2 py-1 text-[12px] opacity-85 hover:opacity-100'

  return (
    <div className={`rounded-md border-[0.5px] px-3 py-2.5 ${toneClass}`}>
      <div className="flex items-start gap-2">
        <div className="mt-0.5 shrink-0">
          {unfinished ? (
            <Mail size={16} strokeWidth={1.75} />
          ) : (
            <CheckCircle2 size={16} strokeWidth={1.75} />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium">{card.title}</div>
          <div className="mt-0.5 text-[12px] opacity-90">
            {pending
              ? inviteeQuestion(card.candidates)
              : deliver
                ? 'Notes are ready but nothing was sent yet.'
                : resurfacedSendLaterMessage(card.emailedAt, card.inviteeDeliveryStatus)}
          </div>
          {namesLine && <div className="mt-0.5 text-[12px] opacity-90">{namesLine}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {pending && onAnswer && (
            <>
              <button type="button" className={buttonClass} onClick={() => onAnswer(card.meetingId, true)}>
                Email invitees
              </button>
              <button type="button" className={buttonClass} onClick={() => onAnswer(card.meetingId, false)}>
                Just me
              </button>
            </>
          )}
          {deliver && onDeliver && (
            <button type="button" className={buttonClass} onClick={() => onDeliver(card.meetingId)}>
              Deliver now
            </button>
          )}
          {card.kind === 'send_later' && onSend && (
            <button type="button" className={buttonClass} onClick={() => onSend(card.meetingId)}>
              {sendLaterLabel(card.candidates.length)}
            </button>
          )}
          {/* A pending question is answered, and "Just me" is its way out; the
              other two can be dismissed (a delivery that can never succeed
              still needs an exit). */}
          {!pending && onDismiss && (
            <button
              type="button"
              className="text-[12px] opacity-80 hover:opacity-100"
              onClick={() => onDismiss(card.meetingId)}
            >
              Dismiss
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function PostCaptureNotice({
  notice,
  onDismiss,
  onRetry,
  onAnswerInvitees,
  onSendToInvitees
}: {
  notice: NonNullable<HomeProps['postCaptureNotice']>
  onDismiss?: () => void
  onRetry?: (meetingId: string, title: string) => void
  onAnswerInvitees?: (meetingId: string, approved: boolean) => void
  onSendToInvitees?: (meetingId: string, title: string, count: number) => void
}): JSX.Element {
  const failed = notice.state.endsWith('_failed')
  const awaiting = notice.state === 'awaiting_invitees'
  const icon =
    notice.state === 'ready' ? (
      <CheckCircle2 size={16} strokeWidth={1.75} />
    ) : failed ? (
      <XCircle size={16} strokeWidth={1.75} />
    ) : awaiting ? (
      <Mail size={16} strokeWidth={1.75} />
    ) : (
      <Spinner size={16} />
    )
  const toneClass =
    notice.state === 'ready'
      ? 'border-edge-success bg-bg-success text-content-success'
      : failed
        ? 'border-edge-danger bg-bg-danger text-content-danger'
        : 'border-edge-info bg-bg-info text-content-info'
  const actionLabel =
    notice.state === 'upload_failed'
      ? 'Retry upload'
      : notice.state === 'processing_failed'
        ? 'Check status'
        : notice.state === 'email_failed'
          ? 'Retry email'
          : null
  const invitees = notice.invitees ?? []
  // The card carries the FULL list; the toast only fits three names (D9).
  const namesLine = awaiting ? inviteeNamesLine(invitees) : null
  const sendLater = notice.state === 'ready' && invitees.length > 0
  const buttonClass =
    'rounded-sm border-[0.5px] border-current px-2 py-1 text-[12px] opacity-85 hover:opacity-100'

  return (
    <div className={`rounded-md border-[0.5px] px-3 py-2.5 ${toneClass}`}>
      <div className="flex items-start gap-2">
        <div className="mt-0.5 shrink-0">{icon}</div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium">{notice.title}</div>
          {failed && notice.errorCode !== undefined && (
            <div className="mt-0.5 text-[12px] font-semibold">
              Failed: {categoryLabel(notice.errorCode)}
            </div>
          )}
          <div className="mt-0.5 text-[12px] opacity-90">{notice.message}</div>
          {namesLine && <div className="mt-0.5 text-[12px] opacity-90">{namesLine}</div>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {awaiting && onAnswerInvitees && (
            <>
              <button
                type="button"
                className={buttonClass}
                onClick={() => onAnswerInvitees(notice.meetingId, true)}
              >
                Email invitees
              </button>
              <button
                type="button"
                className={buttonClass}
                onClick={() => onAnswerInvitees(notice.meetingId, false)}
              >
                Just me
              </button>
            </>
          )}
          {sendLater && onSendToInvitees && (
            <button
              type="button"
              className={buttonClass}
              onClick={() => onSendToInvitees(notice.meetingId, notice.title, invitees.length)}
            >
              {sendLaterLabel(invitees.length)}
            </button>
          )}
          {actionLabel && onRetry && (
            <button
              type="button"
              className={buttonClass}
              onClick={() => onRetry(notice.meetingId, notice.title)}
            >
              {actionLabel}
            </button>
          )}
          {/* No Dismiss while awaiting: the timeout resolves it (spec §3.1). */}
          {notice.state !== 'processing' && notice.state !== 'emailing' && !awaiting && onDismiss && (
            <button type="button" className="text-[12px] opacity-80 hover:opacity-100" onClick={onDismiss}>
              Dismiss
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function CaptureCard({
  onStart,
  onUpload,
  recordingActive = false,
  people,
  directoryUnavailable,
  onOpenSettings,
  userName
}: {
  onStart: (title: string, attendees: ManualAttendee[], durationMinutes: number) => void
  onUpload: (title: string, file: File, attendees: ManualAttendee[]) => void
  /** Capture actions are disabled while a recording is active or finishing. */
  recordingActive?: boolean
  people: StaffMember[]
  directoryUnavailable: boolean
  onOpenSettings?: () => void
  userName?: string
}): JSX.Element {
  const [title, setTitle] = useState('')
  const [durationText, setDurationText] = useState(String(ADHOC_DURATION_DEFAULT_MINUTES))
  const [attendees, setAttendees] = useState<ManualAttendee[]>([])
  const [attendeesOpen, setAttendeesOpen] = useState(false)
  const hasTitle = title.trim().length > 0
  const canUpload = hasTitle && !recordingActive

  return (
    <Card variant="flat">
      <div className="mb-3.5 flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {/* The panel has no title bar, so its minimise/close live here, on the
              same row as Settings and the avatar. That single row is what
              removed the empty band that used to sit above this card. */}
          <WindowControls />
          <div className="min-w-0">
            <p className="mb-0.5 mt-0 text-[12px] text-content-tertiary">Manual capture</p>
            <h2 className="m-0 text-[20px] font-medium text-content-primary">New meeting</h2>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {onOpenSettings ? (
            <button
              type="button"
              title="Settings"
              aria-label="Open settings"
              onClick={onOpenSettings}
              className="ui-control flex h-7 w-7 items-center justify-center rounded-md text-content-tertiary hover:bg-bg-secondary hover:text-content-secondary"
            >
              <Settings size={16} strokeWidth={1.75} />
            </button>
          ) : null}
          <span title={userName ?? 'Signed-in user'}>
            <Avatar initials={initialsOf(userName)} tone="brand" />
          </span>
        </div>
      </div>
      <label
        htmlFor="meeting-title"
        className="mb-1.5 block text-[14px] font-medium text-content-primary"
      >
        Meeting title
      </label>
      <input
        id="meeting-title"
        type="text"
        value={title}
        disabled={recordingActive}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="e.g. Tax compliance — Henderson & Co"
        className="ui-control h-7 w-full rounded-control border border-edge-tertiary bg-bg-secondary px-2 text-[14px] text-content-primary placeholder:text-content-tertiary focus:border-brand-blue focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
      />
      <label
        htmlFor="meeting-duration"
        className="mb-1.5 mt-3 block text-[14px] font-medium text-content-primary"
      >
        Planned duration
      </label>
      <div className="flex items-center gap-2">
        {/* type="text", not "number": the native spinner buttons clash with
            the flat design system and nobody clicks to 30 — people type.
            clampAdhocDurationMinutes sanitizes on blur and on start. */}
        <input
          id="meeting-duration"
          type="text"
          inputMode="numeric"
          value={durationText}
          disabled={recordingActive}
          onChange={(e) => setDurationText(e.target.value)}
          onBlur={() => setDurationText(String(clampAdhocDurationMinutes(durationText)))}
          className="ui-control h-7 w-20 rounded-control border border-edge-tertiary bg-bg-secondary px-2 text-[14px] text-content-primary focus:border-brand-blue focus:outline-none disabled:cursor-not-allowed disabled:opacity-45"
        />
        <span className="text-[12px] text-content-tertiary">
          minutes · a reminder offers Extend 5 minutes before the end
        </span>
      </div>
      <button
        type="button"
        aria-expanded={attendeesOpen}
        onClick={() => setAttendeesOpen((open) => !open)}
        className="ui-control my-3 grid w-full grid-cols-[1fr_auto_auto] items-center gap-2.5 border-y border-edge-tertiary bg-transparent py-2.5 text-left text-[14px] text-content-primary max-[400px]:grid-cols-[1fr_auto]"
      >
        <span className="flex items-center gap-2">
          <Users size={16} aria-hidden="true" />
          Add attendees
        </span>
        <span className="mn-disclosure-detail text-[12px] text-content-tertiary">
          {attendees.length > 0 ? `${attendees.length} selected · optional` : 'Optional'}
        </span>
        <ChevronDown
          size={16}
          aria-hidden="true"
          className={`text-content-tertiary transition-transform duration-150 ${
            attendeesOpen ? 'rotate-180' : ''
          }`}
        />
      </button>
      {attendeesOpen && (
        <div className="ui-enter">
          <AttendeePicker
            people={people}
            selected={attendees}
            onChange={setAttendees}
            disabled={recordingActive}
            directoryUnavailable={directoryUnavailable}
          />
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <label
          className={`ui-control flex min-h-7 items-center justify-center gap-1 rounded-control border border-edge-secondary bg-bg-secondary px-2 text-[14px] text-content-primary ${
            canUpload ? 'cursor-pointer hover:bg-bg-tertiary' : 'cursor-not-allowed opacity-45'
          }`}
          title={
            recordingActive
              ? 'Capture actions are unavailable while the current recording finishes'
              : hasTitle
                ? 'Upload an existing recording'
                : 'Enter a meeting name first'
          }
        >
          <Upload size={16} strokeWidth={1.75} />
          Upload recording
          <input
            type="file"
            accept="audio/*,video/webm"
            className="hidden"
            disabled={!canUpload}
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) onUpload(title.trim(), file, attendees)
              e.target.value = ''
            }}
          />
        </label>
        <button
          type="button"
          disabled={!canUpload}
          onClick={() => onStart(title.trim(), attendees, clampAdhocDurationMinutes(durationText))}
          className="ui-control flex min-h-7 items-center justify-center gap-1 rounded-control border border-transparent bg-[var(--color-button-primary)] px-2 text-[14px] text-[var(--color-button-primary-text)] hover:bg-[var(--color-button-primary-hover)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Mic size={16} strokeWidth={1.75} />
          Start recording
        </button>
      </div>
    </Card>
  )
}
