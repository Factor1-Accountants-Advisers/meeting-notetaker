import { useId, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { AudioLines, Bell, Check, CircleAlert, Ellipsis, Info, Trash2, TriangleAlert, Users, X } from 'lucide-react'

export interface NotificationInboxRow {
  id: string
  title: string
  message: string
  /** Unix timestamp in milliseconds. */
  occurredAt: number
  read: boolean
  tone: 'info' | 'success' | 'warning' | 'danger'
  actionLabel?: string
}

export type RecordingRecoveryItem = {
  id: string
  title: string
  kind: 'interrupted' | 'saved'
}

const toneStyle = {
  info: { Icon: Info, className: 'bg-bg-info text-brand-navy dark:text-content-info' },
  success: { Icon: Check, className: 'bg-bg-success text-content-success' },
  warning: { Icon: TriangleAlert, className: 'bg-bg-warning text-content-warning' },
  danger: { Icon: CircleAlert, className: 'bg-bg-danger text-content-danger' }
} satisfies Record<NotificationInboxRow['tone'], { Icon: typeof Info; className: string }>

const controlClass = 'ui-control min-h-8 rounded-control border px-3 py-1 text-[13px]'
const secondaryClass = `${controlClass} border-edge-secondary text-content-primary hover:bg-bg-secondary`
const primaryClass = `${controlClass} border-transparent bg-[var(--color-button-primary)] text-[var(--color-button-primary-text)] hover:bg-[var(--color-button-primary-hover)]`
const iconClass = 'flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-bg-info text-brand-navy dark:text-content-info'
const timestampFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** Mount one feedback dialog at a time and unmount when its close callback fires. */
function FeedbackDialog({
  title,
  icon,
  subject,
  description,
  children,
  footer,
  onClose
}: {
  title: string
  icon: ReactNode
  subject?: string
  description?: string
  children?: ReactNode
  footer?: ReactNode
  onClose: () => void
}): JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const descriptionId = useId()

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    // The native modal makes the panel behind it inert and restores focus on close.
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-feedback-initial-focus]')?.focus()
    return () => dialog.close()
  }, [])

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      aria-describedby={subject || description ? descriptionId : undefined}
      aria-modal="true"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      // The native top layer escapes #root's paint containment. Inset the scrim
      // to the panel surface so it doesn't paint over the transparent margin.
      className="ui-backdrop fixed inset-[calc(var(--panel-inset)+1px)] m-0 h-auto max-h-none w-auto max-w-none items-center justify-center overflow-hidden rounded-[var(--border-radius-panel)] bg-[var(--color-background-modal)] p-3 text-content-primary backdrop:bg-transparent open:flex"
      data-no-drag
    >
      <section className="ui-enter flex max-h-full min-w-0 w-full max-w-[460px] flex-col overflow-hidden rounded-card border border-edge-secondary bg-[var(--color-background-popover)]">
        <header className={`flex shrink-0 items-start gap-2.5 px-3.5 py-3${children ? ' border-b border-edge-tertiary' : ''}`}>
          <span aria-hidden="true" className={iconClass}>{icon}</span>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="m-0 text-[18px] font-medium">{title}</h2>
            {(subject || description) && (
              <div id={descriptionId}>
                {subject && <p className="m-0 mt-1 break-words text-[14px] font-medium">{subject}</p>}
                {description && <p className="m-0 mt-1 break-words text-[12px] text-content-secondary">{description}</p>}
              </div>
            )}
          </div>
          <button
            type="button"
            aria-label={`Close ${title.toLowerCase()}`}
            data-feedback-initial-focus
            onClick={onClose}
            className="ui-control flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-content-tertiary hover:bg-bg-secondary hover:text-content-primary"
          >
            <X aria-hidden="true" size={17} />
          </button>
        </header>
        {children && <div
          role="region"
          aria-labelledby={titleId}
          tabIndex={0}
          className="min-h-0 overflow-y-auto overscroll-contain px-3.5 py-3 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-blue"
        >
          {children}
        </div>}
        {footer && <footer className="shrink-0 border-t border-edge-tertiary px-3.5 py-2.5">{footer}</footer>}
      </section>
    </dialog>
  )
}

function RecordingRecoveryList({ items, pending, onReview, onDiscard }: {
  items: readonly RecordingRecoveryItem[]
  pending: boolean
  onReview: (item: RecordingRecoveryItem) => void
  onDiscard?: (item: RecordingRecoveryItem) => void
}): JSX.Element {
  const [openActions, setOpenActions] = useState<string | null>(null)
  return (
    <ul className="m-0 grid list-none gap-2 p-0">
      {items.map((item) => {
        const key = `${item.kind}:${item.id}`
        const actionsOpen = !pending && openActions === key
        return (
        <li key={key} className="min-w-0 rounded-control border border-edge-tertiary bg-bg-primary"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setOpenActions((open) => open === key ? null : open)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !actionsOpen) return
            event.preventDefault()
            event.stopPropagation()
            event.currentTarget.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus()
            setOpenActions(null)
          }}
        >
          <div className="flex min-w-0 items-center gap-1 pr-1.5">
          <button
            type="button"
            disabled={pending}
            onClick={() => onReview(item)}
            className="ui-control flex min-w-0 flex-1 items-center gap-2.5 rounded-control p-2.5 text-left hover:bg-bg-secondary disabled:opacity-60"
          >
            <span aria-hidden="true" className={iconClass}><AudioLines size={17} /></span>
            <span className="min-w-0 flex-1 break-words">
              <span className="block text-[14px] font-medium">{item.title}</span>
              <span className="block text-[12px] text-content-secondary">
                {item.kind === 'interrupted' ? 'Recording interrupted' : 'Saved recording not uploaded'}
              </span>
            </span>
            <span className="shrink-0 rounded-control bg-[var(--color-button-primary)] px-2.5 py-1.5 text-[12px] text-[var(--color-button-primary-text)]">Transcribe</span>
          </button>
          {onDiscard && (
            <button
              type="button"
              disabled={pending}
              onClick={() => setOpenActions(actionsOpen ? null : key)}
              aria-label={`More actions for ${item.title}`}
              aria-expanded={actionsOpen}
              className="ui-control grid h-8 w-8 shrink-0 place-items-center rounded-md text-content-secondary hover:bg-bg-secondary disabled:opacity-60"
            >
              <Ellipsis aria-hidden="true" size={17} />
            </button>
          )}
          </div>
          {onDiscard && actionsOpen && (
            <div className="flex justify-end border-t border-edge-tertiary px-2.5 py-1.5">
              <button type="button" onClick={() => onDiscard(item)} aria-label={`Discard recording: ${item.title}`} className={`${secondaryClass} flex items-center gap-1.5 text-content-danger`}>
                <Trash2 aria-hidden="true" size={14} /> Discard recording
              </button>
            </div>
          )}
        </li>
        )
      })}
    </ul>
  )
}

export function RecordingRecoveryPicker({ items, onReview, onClose }: {
  items: readonly RecordingRecoveryItem[]
  onReview: (item: RecordingRecoveryItem) => void
  onClose: () => void
}): JSX.Element {
  return (
    <FeedbackDialog
      title="Recordings need attention"
      icon={<AudioLines size={17} />}
      description="Choose a recording to recover, or come back later from Notifications."
      onClose={onClose}
      footer={<div className="flex justify-end"><button type="button" onClick={onClose} className={secondaryClass}>Not now</button></div>}
    >
      <RecordingRecoveryList items={items} pending={false} onReview={onReview} />
    </FeedbackDialog>
  )
}

export function DiscardRecordingDialog({ item, pending, failed, onConfirm, onClose }: {
  item: RecordingRecoveryItem
  pending: boolean
  failed: boolean
  onConfirm: () => void
  onClose: () => void
}): JSX.Element {
  const close = (): void => { if (!pending) onClose() }
  return (
    <FeedbackDialog
      title="Discard saved recording?"
      icon={<Trash2 size={17} />}
      subject={item.title}
      description="This removes this local copy of the audio. It cannot be undone."
      onClose={close}
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" disabled={pending} onClick={close} className={secondaryClass}>Keep recording</button>
          <button type="button" disabled={pending} onClick={onConfirm} className={`${secondaryClass} text-content-danger`}>
            {pending ? 'Discarding…' : 'Discard recording'}
          </button>
        </div>
      )}
    >
      {failed && <p role="alert" className="m-0 text-[12px] text-content-warning">Could not discard this copy. Try again.</p>}
    </FeedbackDialog>
  )
}

export function NotificationInbox({
  rows,
  recoveryItems,
  recoveryPending,
  onReviewRecovery,
  onDiscardRecovery,
  onAction,
  onMarkAllRead,
  onClose
}: {
  rows: readonly NotificationInboxRow[]
  recoveryItems: readonly RecordingRecoveryItem[]
  recoveryPending: boolean
  onReviewRecovery: (item: RecordingRecoveryItem) => void
  onDiscardRecovery: (item: RecordingRecoveryItem) => void
  onAction: (id: string) => void
  onMarkAllRead: () => void
  onClose: () => void
}): JSX.Element {
  const unreadCount = rows.filter((row) => !row.read).length

  return (
    <FeedbackDialog
      title="Notifications"
      icon={<Bell size={17} />}
      description="Updates about your recordings and meeting notes."
      onClose={onClose}
      footer={rows.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span role="status" className="text-[12px] text-content-secondary">
            {unreadCount > 0 ? `${unreadCount} unread` : recoveryItems.length ? 'No unread updates' : 'All caught up'}
          </span>
          <button
            type="button"
            aria-disabled={unreadCount === 0}
            onClick={() => { if (unreadCount > 0) onMarkAllRead() }}
            className={`${secondaryClass} aria-disabled:cursor-default aria-disabled:opacity-60 aria-disabled:hover:bg-transparent`}
          >
            Mark all as read
          </button>
        </div>
      )}
    >
      {recoveryItems.length > 0 && (
        <section aria-label="Needs attention" className="mb-3">
          <h3 className="m-0 mb-2 text-[14px] font-medium">Needs attention</h3>
          <RecordingRecoveryList items={recoveryItems} pending={recoveryPending} onReview={onReviewRecovery} onDiscard={onDiscardRecovery} />
        </section>
      )}
      {rows.length === 0 && recoveryItems.length === 0 ? (
        <div className="rounded-control bg-bg-primary px-4 py-5 text-center">
          <p className="m-0 font-medium">No notifications yet</p>
          <p className="m-0 mt-1 text-[13px] text-content-secondary">New updates will appear here.</p>
        </div>
      ) : rows.length > 0 && (
        <ul aria-label="Notification history" className="m-0 grid list-none gap-2 p-0">
          {rows.map((row) => {
            const { Icon, className } = toneStyle[row.tone]
            const date = new Date(row.occurredAt)
            return (
              <li key={row.id} className="flex min-w-0 items-start gap-2.5 rounded-control border border-edge-tertiary bg-bg-primary p-2.5">
                <span aria-hidden="true" className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${className}`}>
                  <Icon size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <h3 className="m-0 min-w-0 break-words text-[14px] font-medium">{row.title}</h3>
                    {!row.read && (
                      <span className="rounded-full bg-bg-info px-1.5 text-[11px] font-medium text-brand-navy dark:text-content-info">Unread</span>
                    )}
                  </div>
                  <p className="m-0 mt-0.5 whitespace-pre-wrap break-words text-[13px] text-content-secondary">{row.message}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="text-[12px] text-content-tertiary">
                      {Number.isNaN(date.getTime()) ? 'Unknown time' : (
                        <time dateTime={date.toISOString()}>{timestampFormat.format(date)}</time>
                      )}
                    </span>
                    {row.actionLabel && (
                      <button
                        type="button"
                        onClick={() => onAction(row.id)}
                        aria-label={`${row.actionLabel}: ${row.title}`}
                        className={`${secondaryClass} max-w-full break-words`}
                      >
                        {row.actionLabel}
                      </button>
                    )}
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </FeedbackDialog>
  )
}

export function InviteeDecisionDialog({
  title,
  inviteeNames,
  expires = false,
  onApprove,
  onDecline,
  onClose
}: {
  title: string
  inviteeNames: readonly string[]
  expires?: boolean
  onApprove: () => void
  onDecline: () => void
  onClose: () => void
}): JSX.Element {
  return (
    <FeedbackDialog
      title="Meeting notes are ready"
      icon={<Users size={17} />}
      description="Would you like to share the notes with these invitees?"
      onClose={onClose}
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button type="button" onClick={onDecline} className={secondaryClass}>Just me</button>
          <button type="button" onClick={onApprove} className={primaryClass}>Email invitees</button>
        </div>
      )}
    >
      <h3 className="m-0 break-words text-[14px] font-medium">{title}</h3>
      {inviteeNames.length > 0 ? (
        <ul aria-label="Invitees" className="mb-0 mt-2 list-none divide-y divide-edge-tertiary rounded-control bg-bg-primary px-2.5">
          {inviteeNames.map((name, index) => (
            <li key={`${index}-${name}`} className="break-words py-1.5 text-[13px] text-content-secondary">{name}</li>
          ))}
        </ul>
      ) : (
        <p className="mb-0 mt-2 text-[13px] text-content-secondary">No invitee names are available to review.</p>
      )}
      {expires && (
        <p className="mb-0 mt-2 text-[12px] text-content-secondary">
          If you don’t choose, only the organiser gets the transcript. You can still send it to invitees later from Notifications.
        </p>
      )}
    </FeedbackDialog>
  )
}

export function RecordingRecoveryDialog({
  item,
  pending,
  problem,
  onConfirm,
  onClose
}: {
  item: RecordingRecoveryItem
  pending: boolean
  problem: 'retry' | 'no-audio' | null
  onConfirm: () => void
  onClose: () => void
}): JSX.Element {
  return (
    <FeedbackDialog
      title={item.kind === 'interrupted' ? 'Recording interrupted' : 'Recording not uploaded'}
      icon={<AudioLines size={17} />}
      subject={item.title}
      description={problem === 'no-audio'
        ? 'No saved audio was found. There is nothing to transcribe.'
        : item.kind === 'interrupted'
          ? 'Would you like to transcribe the audio saved before the recording stopped?'
          : 'This recording is saved on this device. Would you like to upload it for transcription?'}
      onClose={onClose}
      footer={(
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button type="button" onClick={onClose} className={secondaryClass}>
            {pending ? 'Back to notifications' : problem === 'no-audio' ? 'Close' : 'Not now'}
          </button>
          {problem !== 'no-audio' && (
            <button type="button" disabled={pending} onClick={onConfirm} className={`${primaryClass} disabled:opacity-60`}>
              {pending ? 'Uploading…' : 'Transcribe saved audio'}
            </button>
          )}
        </div>
      )}
    >
      {problem === 'retry' && <p role="alert" className="m-0 text-[12px] text-content-warning">
        Could not start transcription. Your audio is still available to retry.
      </p>}
    </FeedbackDialog>
  )
}
