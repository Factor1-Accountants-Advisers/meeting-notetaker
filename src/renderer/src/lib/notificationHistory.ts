import type { PostCaptureNotice } from './feedback'

export type NotificationTone = 'info' | 'success' | 'warning' | 'danger'
export type NotificationEvent = {
  id: string
  title: string
  message: string
  tone: NotificationTone
  occurredAt: number
  read: boolean
}
export type NotificationInput = Omit<NotificationEvent, 'read'>

export const HISTORY_LIMIT = 50
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const tones = new Set(['info', 'success', 'warning', 'danger'])

export function notificationHistoryKey(account: string): string {
  return `mn.notifications.v1:${encodeURIComponent(account.trim().toLowerCase())}`
}

function isEvent(value: unknown): value is NotificationEvent {
  if (!value || typeof value !== 'object') return false
  const row = value as Partial<NotificationEvent>
  return typeof row.id === 'string' && row.id.length > 0 && row.id.length <= 512 &&
    typeof row.title === 'string' && row.title.length <= 256 &&
    typeof row.message === 'string' && row.message.length <= 256 &&
    typeof row.occurredAt === 'number' && Number.isFinite(row.occurredAt) &&
    typeof row.read === 'boolean' && typeof row.tone === 'string' && tones.has(row.tone)
}

function retained(rows: NotificationEvent[], now: number): NotificationEvent[] {
  return rows.filter((row) => row.occurredAt >= now - RETENTION_MS).slice(0, HISTORY_LIMIT)
}

export function parseNotificationHistory(raw: string | null, now: number): NotificationEvent[] {
  try {
    const rows: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(rows) ? retained(rows.filter(isEvent), now) : []
  } catch {
    return []
  }
}

export function recordNotification(rows: NotificationEvent[], event: NotificationInput): NotificationEvent[] {
  // Polls and restart hydration must not create duplicates or turn a read badge
  // back on. A genuinely different stage has a different id.
  if (rows.some((row) => row.id === event.id)) return rows
  return retained([{ ...event, title: event.title.slice(0, 256), message: event.message.slice(0, 256), read: false }, ...rows], event.occurredAt)
}

export function markNotificationsRead(rows: NotificationEvent[], id?: string): NotificationEvent[] {
  if (!rows.some((row) => !row.read && (id === undefined || row.id === id))) return rows
  return rows.map((row) => id === undefined || row.id === id ? { ...row, read: true } : row)
}

export function postCaptureNotification(notice: NonNullable<PostCaptureNotice>, now: number): NotificationInput {
  // Persist only short product copy, not provider diagnostics or invitee names.
  const details: Record<typeof notice.state, {message: string; tone: NotificationTone}> = {
    processing: { message: 'Preparing your meeting notes.', tone: 'info' },
    awaiting_invitees: { message: 'Transcript ready. Review who should receive it.', tone: 'info' },
    emailing: { message: 'Delivering meeting notes.', tone: 'info' },
    ready: { message: 'Meeting notes are ready.', tone: 'success' },
    upload_failed: { message: 'Upload did not finish. Check the available recovery action.', tone: 'danger' },
    processing_failed: { message: 'Meeting notes could not be prepared. Check the status.', tone: 'danger' },
    email_failed: { message: 'Delivery could not be confirmed. Check the outcome before retrying.', tone: 'warning' }
  }
  const sendLater = notice.state === 'ready' && Boolean(notice.invitees?.length)
  return {
    id: `capture:${notice.meetingId}:${notice.state}${sendLater ? ':send-later' : ''}`,
    title: notice.title,
    occurredAt: now,
    ...details[notice.state],
    ...(sendLater ? { message: 'Your copy is ready. You can still send the transcript to invitees.' } : {})
  }
}

export function inviteePromptPresentation(visible: boolean, focused: boolean, canInterrupt: boolean): 'in-app' | 'toast' {
  return visible && focused && canInterrupt ? 'in-app' : 'toast'
}
