import type { BlobStatus } from '../data/mock'
import type { MeetingDto } from './api'
import type { InviteeCandidate } from './inviteePrompt'

/**
 * The feedback seam: everything whose job is telling the user what just
 * happened, or what is happening in the background.
 *
 * This module is the single home for that vocabulary (the notice types, their
 * derivation, and their wording) so the presentation of feedback can change in
 * one place instead of being re-decided at every call site in `App.tsx`.
 *
 * The split is deliberate: this file stays free of React and of transport so it
 * can be exercised directly by `scripts/verify-feedback-*.ts`, while the
 * components that render these values live in `components/feedback/`.
 */

/** Where a post-capture (upload → transcribe → deliver) run currently stands. */
export type PostCaptureState =
  | 'processing'
  // IN-488: notes are ready and delivery is held on the owner's answer.
  | 'awaiting_invitees'
  | 'emailing'
  | 'ready'
  | 'upload_failed'
  | 'processing_failed'
  | 'email_failed'

export type PostCaptureNotice = {
  state: PostCaptureState
  meetingId: string
  title: string
  message: string
  // IN-391 category code for the *_failed states (Task 7b). Three-way:
  // a real FailureCategory string when a classified DTO was in scope; null
  // when the state is a genuine failure but no DTO carried a code (renders
  // the same "Processing error" fallback the chips use); omitted/undefined
  // when the notice is NOT actually a failure (the email-unconfirmed
  // sub-case of 'email_failed' — IN-478 — must never show a Failed: label).
  errorCode?: string | null
  // IN-488. awaiting_invitees: the people being asked about. ready: present
  // only when "Send to N invitees" is offered.
  invitees?: InviteeCandidate[]
} | null

export type BlobDeliveryNotice = {
  status: BlobStatus
  meetingId: string
  title: string
  message: string
  retrying: boolean
  errorCode?: string | null
}

export type BlobDeliveryState = Pick<
  MeetingDto,
  'blob_status' | 'blob_error_message' | 'blob_error_code'
>

export const BLOB_DELIVERY_FALLBACK = 'Secure storage upload failed. Retry when connected.'
export const BLOB_DELIVERY_TAKING_LONGER =
  'Secure storage is taking longer than expected. You can continue working while it finishes.'
export const BLOB_DELIVERY_SLOW_POLL_AFTER_MS = 10 * 60 * 1000

/**
 * The notice for one meeting's secure-storage upload. `retrying` only means
 * something while the upload is still pending — a failed retry has become an
 * error, and an uploaded meeting is done.
 */
export function blobDeliveryNotice(
  meetingId: string,
  title: string,
  meeting: BlobDeliveryState,
  retrying: boolean,
  pendingMessage = 'Saving meeting record to secure storage…'
): BlobDeliveryNotice {
  const status = meeting.blob_status
  return {
    status,
    meetingId,
    title,
    message:
      status === 'uploaded'
        ? 'Meeting record saved to secure storage.'
        : status === 'pending'
          ? pendingMessage
          : meeting.blob_error_message ?? BLOB_DELIVERY_FALLBACK,
    retrying: status === 'pending' && retrying,
    // No blob-status equivalent of "unconfirmed" exists, so it's always safe
    // to thread the DTO's code straight through (null on success/pending).
    errorCode: meeting.blob_error_code
  }
}
