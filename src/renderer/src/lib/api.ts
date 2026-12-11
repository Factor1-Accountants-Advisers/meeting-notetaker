import { Banknote, Calculator, ReceiptText, Users, type LucideIcon } from 'lucide-react'
import type { Tone } from '@renderer/components/ui/tones'
import type { Priority, Status } from '@renderer/components/ui/Pill'
import type {
  ActionItem,
  BlobStatus,
  DeliveryStatus,
  EnrollmentState,
  Meeting,
  PipelineStage,
  PipelineStatus,
  SharePointStatus,
  StaffMember
} from '@renderer/data/mock'
import {
  interpretInviteesResponse,
  type InviteeDecision,
  type InviteeDecisionSource,
  type InviteeDeliveryStatus,
  type InviteeState
} from './inviteePrompt'

// ---------------------------------------------------------------------------
// Wire shapes (backend/app/schemas.py). Keep in sync.
// ---------------------------------------------------------------------------

interface PersonEnrollmentDto {
  employee_id: string
  display_name: string
  role: string
  enrolled: boolean
  model_version: string | null
  reenrollment_required: boolean
  /** Active central voiceprint (Slice-2 store) — counts as enrolled. */
  centrally_enrolled?: boolean
}

export interface MeetingDto {
  id: string
  title: string
  context: string
  source: 'online' | 'in_person' | 'upload'
  owner_id: string
  status: 'draft' | 'finalized'
  created_at: string
  duration_seconds: number | null
  unknown_speaker_count: number
  action_item_count: number
  pipeline_status: PipelineStatus
  pipeline_stage: PipelineStage
  pipeline_stage_message: string
  processing_error_code: string | null
  delivery_status: DeliveryStatus
  delivery_error_message: string | null
  delivery_error_code: string | null
  /** When the organiser's email went out (IN-478 replay field). */
  delivery_emailed_at?: string | null
  // IN-488. Optional: a backend from before IN-488 sends none of these.
  invitee_decision?: InviteeDecision
  invitee_delivery_status?: InviteeDeliveryStatus
  invitee_recipients?: string[]
  invitee_error_message?: string | null
  invitee_error_code?: string | null
  sharepoint_status: SharePointStatus
  sharepoint_error_message: string | null
  sharepoint_error_code: string | null
  /** Option A (IN-398): saved, but view access could not be granted to some attendees. */
  sharepoint_grant_warning?: string | null
  sharepoint_web_url: string | null
  blob_status: BlobStatus
  blob_error_message: string | null
  blob_error_code: string | null
  call_lookup_status?: 'not_applicable' | 'pending' | 'unavailable' | 'ambiguous' | 'resolved' | 'expired'
  call_lookup_next_retry_at?: string | null
  call_lookup_deadline_at?: string | null
  call_lookup_last_attempt_at?: string | null
  call_lookup_attempts?: number
  call_lookup_error_message?: string | null
  graph_metadata?: GraphMeetingMetadataDto | null
  manual_attendees: ManualMeetingAttendee[]
}

export interface ManualMeetingAttendee {
  name?: string | null
  email: string
}

export interface GraphMeetingMetadata {
  title?: string
  attendees: { name?: string; email?: string; response?: string }[]
  meetingId: string
  // Legacy Slice 1 field carrying the event iCalUId; icalUid is the honest
  // name used from Slice 2 on (IN-384).
  onlineMeetingId?: string
  joinWebUrl?: string
  organizerEmail?: string
  organizerName?: string
  scheduledStartUtc?: string
  description?: string
  icalUid?: string
  promptedTeamsCall?: {
    nonce: string
    observedStartUtc: string
    observedEndUtc?: string
  }
}

export interface GraphMeetingMetadataDto {
  title?: string
  attendees: { name?: string; email?: string; response?: string }[]
  meeting_id: string
  online_meeting_id?: string | null
  join_web_url?: string | null
  organizer_email?: string | null
  organizer_name?: string | null
  scheduled_start_utc?: string | null
  description?: string | null
  ical_uid?: string | null
  prompted_call?: {
    nonce: string
    observed_start_utc: string
    observed_end_utc?: string | null
  } | null
}

export interface ActionItemDto {
  id: string
  meeting_id: string
  meeting_title: string
  owner: string | null
  description: string
  deadline: string | null
  priority: 'high' | 'medium' | 'low'
  status: 'open' | 'done'
}

export interface TranscriptSegmentDto {
  speaker: string
  speaker_known: boolean
  text: string
  start_ms: number
  end_ms: number
  raw_speaker?: string | null
  speaker_source?: string
  speaker_confidence?: number | null
  speaker_evidence_start_ms?: number | null
  speaker_evidence_end_ms?: number | null
  speaker_evidence_job_id?: string | null
  unknown_reason?: string | null
}

export interface MeetingReviewDto {
  meeting: MeetingDto
  summary_text: string | null
  participants: { name: string; known: boolean }[]
  segments: TranscriptSegmentDto[]
  action_items: ActionItemDto[]
}

const PREFIX = '/api/v1'

// ---------------------------------------------------------------------------
// Presentation mapping helpers
// ---------------------------------------------------------------------------

const TONES: Tone[] = ['info', 'success', 'warning', 'danger', 'secondary']
const MEETING_ICONS: LucideIcon[] = [ReceiptText, Users, Calculator, Banknote]

function hash(text: string): number {
  let h = 0
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) | 0
  return Math.abs(h)
}

/** Stable tone from a name so colours don't shuffle between renders. */
export function toneFor(name: string): Tone {
  return TONES[hash(name) % TONES.length]
}

function iconFor(title: string): LucideIcon {
  return MEETING_ICONS[hash(title) % MEETING_ICONS.length]
}

function dayLabel(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

function groupFor(iso: string): Meeting['group'] {
  const then = new Date(iso)
  const now = new Date()
  if (then.toDateString() === now.toDateString()) return 'Today'
  const weekAgo = new Date(now)
  weekAgo.setDate(now.getDate() - 6)
  return then >= weekAgo ? 'Earlier this week' : 'Older'
}

function capitalize<T extends string>(s: string): T {
  return (s.charAt(0).toUpperCase() + s.slice(1)) as T
}

function mapMeeting(dto: MeetingDto): Meeting {
  return {
    id: dto.id,
    title: dto.title,
    context: dto.context,
    date: dayLabel(dto.created_at),
    durationMin: Math.round((dto.duration_seconds ?? 0) / 60),
    actionItems: dto.action_item_count,
    status: dto.status === 'draft' ? 'Draft' : 'Finalized',
    unknownSpeakers: dto.unknown_speaker_count,
    icon: iconFor(dto.title),
    tone: toneFor(dto.title),
    attendees: [], // attendee avatars come with the Graph integration
    group: groupFor(dto.created_at),
    pipelineStatus: dto.pipeline_status,
    pipelineStage: dto.pipeline_stage,
    pipelineStageMessage: dto.pipeline_stage_message,
    processingErrorCode: dto.processing_error_code,
    deliveryStatus: dto.delivery_status,
    deliveryErrorMessage: dto.delivery_error_message,
    deliveryErrorCode: dto.delivery_error_code,
    sharePointStatus: dto.sharepoint_status,
    sharePointErrorMessage: dto.sharepoint_error_message,
    sharePointErrorCode: dto.sharepoint_error_code,
    sharePointWebUrl: dto.sharepoint_web_url,
    blobStatus: dto.blob_status,
    blobErrorMessage: dto.blob_error_message,
    blobErrorCode: dto.blob_error_code,
    source: dto.source
  }
}

export function mapActionItem(dto: ActionItemDto): ActionItem {
  const today = new Date().toISOString().slice(0, 10)
  const overdue = dto.status === 'open' && dto.deadline !== null && dto.deadline < today
  const status: Status = dto.status === 'done' ? 'Done' : overdue ? 'Overdue' : 'Open'
  return {
    id: dto.id,
    description: dto.description,
    sourceMeeting: dto.meeting_title,
    meetingId: dto.meeting_id,
    owner: dto.owner,
    dueLabel: dto.deadline ? `due ${dayLabel(dto.deadline)}` : 'no deadline',
    dueISO: dto.deadline ?? '9999-12-31',
    overdue,
    priority: capitalize<Priority>(dto.priority),
    status
  }
}

// ---------------------------------------------------------------------------
// Fetchers — return null when the backend is unreachable so callers can fall
// back to sample data.
// ---------------------------------------------------------------------------

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

/** Null when outside Electron (browser preview) or the backend is unreachable. */
async function call<T>(method: Method, path: string, body?: unknown, recordingStartAttemptId?: string): Promise<T | null> {
  if (typeof window.api?.request !== 'function') return null
  const res = await window.api.request<T>(method, `${PREFIX}${path}`, body, recordingStartAttemptId)
  return res.ok ? res.body : null
}

function errorMessage(body: unknown): string {
  if (typeof body === 'string') return body
  if (body && typeof body === 'object' && 'detail' in body) {
    const detail = (body as { detail?: unknown }).detail
    if (typeof detail === 'string') return detail
  }
  return 'Request failed'
}

async function callRequired<T>(method: Method, path: string, body?: unknown): Promise<T> {
  if (typeof window.api?.request !== 'function') throw new Error('Backend bridge is unavailable')
  const res = await window.api.request<T>(method, `${PREFIX}${path}`, body)
  if (res.ok && res.body !== null) return res.body as T
  if (res.ok) throw new Error('Backend returned an empty response')
  throw new Error(errorMessage(res.body))
}

/** For endpoints whose success reply has no body (204): `call` would return
 *  `null` for both "accepted" and "failed", so surface `res.ok` instead.
 *  False when the bridge is missing or the request throws. */
async function callOk(method: Method, path: string): Promise<boolean> {
  if (typeof window.api?.request !== 'function') return false
  try {
    const res = await window.api.request<unknown>(method, `${PREFIX}${path}`)
    return res.ok
  } catch {
    return false
  }
}

async function get<T>(path: string): Promise<T | null> {
  return call<T>('GET', path)
}

export async function fetchMeetings(): Promise<Meeting[] | null> {
  const body = await get<MeetingDto[]>('/meetings')
  return body ? body.map(mapMeeting) : null
}

export async function fetchActionItems(): Promise<ActionItem[] | null> {
  const body = await get<ActionItemDto[]>('/action-items')
  return body ? body.map(mapActionItem) : null
}

export async function fetchMeetingReview(meetingId: string): Promise<MeetingReviewDto | null> {
  return get<MeetingReviewDto>(`/meetings/${meetingId}/review`)
}

export async function nameSpeaker(
  meetingId: string,
  label: string,
  name: string
): Promise<MeetingReviewDto | null> {
  return call<MeetingReviewDto>('POST', `/meetings/${meetingId}/name-speaker`, { label, name })
}

export async function finalizeMeeting(meetingId: string): Promise<MeetingDto | null> {
  return call<MeetingDto>('POST', `/meetings/${meetingId}/finalize`)
}

export async function createMeeting(
  title: string,
  meetingLink: string | null,
  source?: 'online' | 'in_person' | 'upload',
  graphMetadata?: GraphMeetingMetadata | null,
  manualAttendees: ManualMeetingAttendee[] = [],
  recordingStartAttemptId?: string
): Promise<MeetingDto | null> {
  // Link present implies an online meeting (loopback + mic); otherwise in-person.
  // The link itself is only used for Graph title/attendee auto-fill later.
  return call<MeetingDto>('POST', '/meetings', {
    title,
    source: source ?? (meetingLink ? 'online' : 'in_person'),
    meeting_link: meetingLink,
    graph_metadata: graphMetadata ? toGraphMetadataDto(graphMetadata) : null,
    manual_attendees: manualAttendees
  }, recordingStartAttemptId)
}

/** Persist the observed hang-up of a consented prompted Teams call. The
 * backend derives the start/source from the stored marker. */
export async function recordPromptedCallEnded(
  meetingId: string,
  endedAtUtc: string
): Promise<MeetingDto | null> {
  return call<MeetingDto>('POST', `/meetings/${meetingId}/call-observation`, {
    ended_at_utc: endedAtUtc
  })
}

/** Ask the local owner-only resolver to consult the Storage API. The response
 * contains only durable local state and trusted attendees. */
export async function resolveCallParticipants(meetingId: string): Promise<MeetingDto | null> {
  return call<MeetingDto>('POST', `/meetings/${meetingId}/call-participants/resolve`)
}

/** Owner-only tidy-up of a meeting that never received audio (join-trigger
 *  false start, spec J4). Resolves true when the backend accepted the delete;
 *  false on any error — callers must not block on it. */
export async function deleteMeeting(meetingId: string): Promise<boolean> {
  return callOk('DELETE', `/meetings/${meetingId}`)
}

/** One system-audio capture segment; offsetMs places it on the merge timeline (IN-468). */
export interface SystemAudioSegmentUpload {
  audioB64: string
  mimeType: string
  offsetMs: number
}

export async function uploadAudio(
  meetingId: string,
  audioB64: string,
  mimeType: string,
  durationSeconds: number | null,
  graphMetadata?: GraphMeetingMetadata | null,
  systemSegments?: SystemAudioSegmentUpload[] | null
): Promise<MeetingDto | null> {
  return call<MeetingDto>('POST', `/meetings/${meetingId}/audio`, {
    audio_b64: audioB64,
    mime_type: mimeType,
    duration_seconds: durationSeconds,
    graph_metadata: graphMetadata ? toGraphMetadataDto(graphMetadata) : null,
    system_segments: systemSegments?.length
      ? systemSegments.map((segment) => ({
          audio_b64: segment.audioB64,
          mime_type: segment.mimeType,
          offset_ms: segment.offsetMs
        }))
      : null
  })
}

function toGraphMetadataDto(metadata: GraphMeetingMetadata): GraphMeetingMetadataDto {
  return {
    title: metadata.title,
    attendees: metadata.attendees,
    meeting_id: metadata.meetingId,
    online_meeting_id: metadata.onlineMeetingId ?? null,
    join_web_url: metadata.joinWebUrl ?? null,
    organizer_email: metadata.organizerEmail ?? null,
    organizer_name: metadata.organizerName ?? null,
    scheduled_start_utc: metadata.scheduledStartUtc ?? null,
    description: metadata.description ?? null,
    ical_uid: metadata.icalUid ?? null,
    prompted_call: metadata.promptedTeamsCall
      ? {
          nonce: metadata.promptedTeamsCall.nonce,
          observed_start_utc: metadata.promptedTeamsCall.observedStartUtc,
          observed_end_utc: metadata.promptedTeamsCall.observedEndUtc ?? null
        }
      : null
  }
}

export async function retryPipeline(meetingId: string): Promise<MeetingDto | null> {
  return call<MeetingDto>('POST', `/meetings/${meetingId}/retry`)
}

export async function retryBlobDelivery(meetingId: string): Promise<MeetingDto | null> {
  return call<MeetingDto>('POST', `/meetings/${meetingId}/blob/retry`)
}

export async function editSegment(
  meetingId: string,
  index: number,
  text: string
): Promise<MeetingReviewDto | null> {
  return call<MeetingReviewDto>('PATCH', `/meetings/${meetingId}/segments/${index}`, { text })
}

export async function patchActionItem(
  itemId: string,
  changes: { owner?: string | null; status?: 'open' | 'done' }
): Promise<ActionItemDto | null> {
  return call<ActionItemDto>('PATCH', `/action-items/${itemId}`, changes)
}

export interface EmailResultDto {
  /** Everyone who has the transcript by email. */
  recipients: string[]
  sent_at: string
  /** Who THIS call emailed (IN-488): everyone on a first send, the invitees
   *  only on a later send, empty on a replay. Absent on an older backend. */
  sent_now?: string[]
}

export async function emailNotes(
  meetingId: string,
  note: string | null,
  recorderEmail?: string | null
): Promise<EmailResultDto | null> {
  return call<EmailResultDto>('POST', `/meetings/${meetingId}/email`, {
    note,
    recorder_email: recorderEmail ?? null
  })
}

export async function saveTranscriptToSharePoint(meetingId: string): Promise<MeetingDto | null> {
  return call<MeetingDto>('POST', `/meetings/${meetingId}/sharepoint`)
}

/** Raw DTOs, for the IN-488 restart filter, which reads fields mapMeeting drops. */
export async function fetchMeetingDtos(): Promise<MeetingDto[] | null> {
  return get<MeetingDto[]>('/meetings')
}

/** Null means "cannot ask: deliver now" (see interpretInviteesResponse). Needs
 *  the HTTP status, which `call` discards, so it uses the bridge directly. */
export async function fetchInvitees(
  meetingId: string,
  recorderEmail?: string | null
): Promise<InviteeState | null> {
  if (typeof window.api?.request !== 'function') return null
  const query = recorderEmail ? `?recorder_email=${encodeURIComponent(recorderEmail)}` : ''
  try {
    return interpretInviteesResponse(
      await window.api.request<unknown>('GET', `${PREFIX}/meetings/${meetingId}/invitees${query}`)
    )
  } catch {
    return null
  }
}

/** Null when the answer could not be recorded (including a 409 because the
 *  meeting was already approved). Sends nothing by itself. */
export async function postInviteeDecision(
  meetingId: string,
  approved: boolean,
  source: InviteeDecisionSource
): Promise<MeetingDto | null> {
  try {
    return await call<MeetingDto>('POST', `/meetings/${meetingId}/invitees/decision`, {
      approved,
      source
    })
  } catch {
    return null
  }
}

export interface AuditEntryDto {
  id: string
  meeting_id: string | null
  actor: string
  action: string
  target: string
  before: string | null
  after: string | null
  at: string
}

export async function fetchAudit(meetingId: string): Promise<AuditEntryDto[] | null> {
  return get<AuditEntryDto[]>(`/meetings/${meetingId}/audit`)
}

/** Direct media URL for the stored meeting audio (dev backend). */
export function audioUrl(meetingId: string): string {
  return `http://127.0.0.1:8787${PREFIX}/meetings/${meetingId}/audio`
}

export interface AccessEntryDto {
  user: string
  role: 'owner' | 'editor' | 'viewer'
}

export async function fetchAccess(meetingId: string): Promise<AccessEntryDto[] | null> {
  return get<AccessEntryDto[]>(`/meetings/${meetingId}/access`)
}

export async function grantAccess(
  meetingId: string,
  user: string,
  role: 'editor' | 'viewer'
): Promise<AccessEntryDto[] | null> {
  return call<AccessEntryDto[]>('POST', `/meetings/${meetingId}/access`, { user, role })
}

export async function revokeAccess(
  meetingId: string,
  user: string
): Promise<AccessEntryDto[] | null> {
  return call<AccessEntryDto[]>('DELETE', `/meetings/${meetingId}/access/${encodeURIComponent(user)}`)
}

export interface SearchResultDto {
  meeting_id: string
  meeting_title: string
  kind: 'meeting' | 'summary' | 'transcript' | 'action_item'
  snippet: string
}

export async function searchAll(q: string): Promise<SearchResultDto[] | null> {
  return get<SearchResultDto[]>(`/search?q=${encodeURIComponent(q)}`)
}

export async function ensureCurrentPerson(name: string, email: string): Promise<StaffMember | null> {
  const dto = await call<PersonEnrollmentDto>('POST', '/people/me', { name, email })
  if (!dto) return null
  return {
    id: dto.employee_id,
    name: dto.display_name,
    role: dto.role,
    tone: toneFor(dto.display_name),
    enrollment: enrollmentState(dto),
    modelVersion: dto.model_version
  }
}

export async function enrollPerson(
  employeeId: string,
  clipsB64: string[],
  mimeType: string,
  sampleSources: ('recorded' | 'uploaded')[],
  consentConfirmed: boolean
): Promise<StaffMember | null> {
  const dto = await callRequired<PersonEnrollmentDto>('POST', `/people/${employeeId}/enroll`, {
    clips_b64: clipsB64,
    mime_type: mimeType,
    consent_confirmed: consentConfirmed,
    sample_sources: sampleSources
  })
  return {
    id: dto.employee_id,
    name: dto.display_name,
    role: dto.role,
    tone: toneFor(dto.display_name),
    enrollment: enrollmentState(dto),
    modelVersion: dto.model_version
  }
}

export interface EnrolmentStatus {
  enrolled_locally: boolean
  centrally_enrolled: boolean
  central_required: boolean
  /**
   * True when the central store could not be consulted (signed-out, offline,
   * storage error) — distinct from a confirmed "no record". Optional so a
   * pre-field backend that omits it reads as false (confirmed semantics).
   */
  centrally_unknown?: boolean
}

export type VoiceprintAdminStatus = 'active' | 'disabled' | 'deleted'

export interface VoiceprintAdminRecord {
  person_id: string
  email: string | null
  display_name: string
  status: VoiceprintAdminStatus
  sample_sources: ('recorded' | 'uploaded')[]
  consent_recorded_at: string
  created_at: string | null
  updated_at: string | null
  disabled_at: string | null
  deleted_at: string | null
  last_used_at: string | null
  voiceprint_count: number
}

export interface VoiceprintAdminActionResponse {
  record: VoiceprintAdminRecord
  audit_event_id: string
}

export interface VoiceprintAuditEvent {
  schema_version: 1
  event_id: string
  occurred_at: string
  actor_oid: string
  actor_name: string
  action: string
  target: string
  correlation_id: string
  details: Record<string, unknown>
}

export async function fetchVoiceprintAdminRecords(): Promise<VoiceprintAdminRecord[]> {
  const response = await callRequired<{ items: VoiceprintAdminRecord[] }>(
    'GET',
    '/voiceprint-admin'
  )
  return response.items
}

export async function fetchVoiceprintAuditEvents(): Promise<VoiceprintAuditEvent[]> {
  const response = await callRequired<{ items: VoiceprintAuditEvent[] }>(
    'GET',
    '/voiceprint-admin/audit-events'
  )
  return response.items
}

export async function disableVoiceprint(
  personOid: string
): Promise<VoiceprintAdminActionResponse> {
  return callRequired<VoiceprintAdminActionResponse>(
    'POST',
    `/voiceprint-admin/${encodeURIComponent(personOid)}/disable`
  )
}

export async function enableVoiceprint(
  personOid: string
): Promise<VoiceprintAdminActionResponse> {
  return callRequired<VoiceprintAdminActionResponse>(
    'POST',
    `/voiceprint-admin/${encodeURIComponent(personOid)}/enable`
  )
}

export async function deleteVoiceprint(
  personOid: string
): Promise<VoiceprintAdminActionResponse> {
  return callRequired<VoiceprintAdminActionResponse>(
    'DELETE',
    `/voiceprint-admin/${encodeURIComponent(personOid)}`
  )
}

export async function fetchEnrolmentStatus(): Promise<EnrolmentStatus | null> {
  return call<EnrolmentStatus>('GET', '/people/me/enrolment-status')
}

export function enrollmentState(dto: PersonEnrollmentDto): EnrollmentState {
  if (dto.reenrollment_required) return 'reenroll_required'
  // Central enrolment counts: since the Slice-2 cutover the per-machine
  // registry no longer reflects colleagues, so "known" = local OR central
  // (empty attendee-dropdown fix, 5 Aug 2026).
  return dto.enrolled || dto.centrally_enrolled ? 'enrolled' : 'not_enrolled'
}

export async function fetchPeople(): Promise<StaffMember[] | null> {
  const body = await get<PersonEnrollmentDto[]>('/people')
  if (!body) return null
  return body.map((dto) => ({
    id: dto.employee_id,
    name: dto.display_name,
    role: dto.role,
    tone: toneFor(dto.display_name),
    enrollment: enrollmentState(dto),
    modelVersion: dto.model_version
  }))
}
