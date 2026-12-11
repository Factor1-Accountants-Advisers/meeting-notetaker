import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { AudioEndpointSnapshot } from '../shared/audio-endpoints'

export interface ApiResponse<T = unknown> {
  ok: boolean
  status: number // 0 = backend unreachable
  body: T | null
}

export interface AutoStartRequest {
  eventId: string
  idempotencyKey: string
  startTimeUtc: string
  endTimeUtc: string
  source: 'auto' | 'manual'
  metadata?: GraphMeetingMetadata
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

export interface AutoStopRequest {
  eventId: string
  idempotencyKey: string
  /** false = discard (join-trigger false start, spec J4): stop capture,
   *  drop the spill, delete the empty backend meeting, no upload. */
  deliver: boolean
}

export interface PromptedTeamsCallEnded {
  eventId: string
  idempotencyKey: string
  nonce: string
  endedAtUtc: string
}

// IN-488 invitee prompt. Mirrors src/main/invitee-prompt-core.ts; declared
// here because the renderer's tsconfig sees the preload types, not src/main.
export interface InviteePromptCandidate {
  name: string | null
  email: string
}

export interface InviteePromptRequest {
  meetingId: string
  title: string
  candidates: InviteePromptCandidate[]
}

export interface InviteeDecisionMessage {
  meetingId: string
  approved: boolean
  source: 'toast' | 'app' | 'timeout'
}

// Crash-safe capture spill (IN-129).
export type SpillStream = 'mic' | 'sys'

export interface SpillMeta {
  title: string
  meetingId: string | null
  source: 'online' | 'in_person'
  mimeType: string
  startedAtUtc: string
  graphMetadata?: unknown
}

export interface SpillEntry extends SpillMeta {
  key: string
  micBytes: number
  sysBytes: number
  endedAtUtc: string
}

// Single funnel to the FastAPI backend via the main process. The renderer
// never touches the network or any credentials directly.
const api = {
  request: <T = unknown>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    recordingStartAttemptId?: string
  ): Promise<ApiResponse<T>> => ipcRenderer.invoke('api:request', { method, path, body, recordingStartAttemptId }),

  /** Persist a finished capture under userData/recordings. */
  saveRecording: (name: string, data: ArrayBuffer): Promise<{ path: string }> =>
    ipcRenderer.invoke('recording:save', name, data),

  /** Load a saved capture for retry after backend/upload failures. */
  readRecording: (name: string): Promise<{ exists: boolean; data?: ArrayBuffer }> =>
    ipcRenderer.invoke('recording:read', name),

  /** List saved capture sets for upload recovery (resurface on restart). */
  listSavedRecordings: (): Promise<{ meetingId: string; savedAtUtc: string }[]> =>
    ipcRenderer.invoke('recording:list-saved'),

  /** Remove a meeting's saved capture set after successful upload or discard. */
  deleteSavedRecording: (meetingId: string): Promise<void> =>
    ipcRenderer.invoke('recording:delete-saved', meetingId),

  /** Open a crash-safe spill session before capture starts (IN-129). */
  spillOpen: (key: string, meta: SpillMeta): Promise<void> =>
    ipcRenderer.invoke('recording:spill-open', key, meta),

  /** Append one MediaRecorder timeslice chunk to the spill file. */
  spillChunk: (key: string, stream: SpillStream, data: ArrayBuffer): Promise<void> =>
    ipcRenderer.invoke('recording:spill-chunk', key, stream, data),

  /** Delete a spill session after a clean stop or user discard. */
  spillDiscard: (key: string): Promise<void> =>
    ipcRenderer.invoke('recording:spill-discard', key),

  /** List interrupted recordings recoverable from spill files. */
  spillList: (): Promise<SpillEntry[]> => ipcRenderer.invoke('recording:spill-list'),

  /** Read a spill part file for recovery upload. */
  spillRead: (key: string, stream: SpillStream): Promise<{ exists: boolean; data?: ArrayBuffer }> =>
    ipcRenderer.invoke('recording:spill-read', key, stream),

  /** Renderer diagnostics mirrored into the main log for live desktop debugging. */
  debugLog: (message: string, details?: unknown): void =>
    ipcRenderer.send('renderer:debug-log', message, details),

  /** Audit actor for backend calls; cleared on sign-out. */
  setUser: (name: string): void => ipcRenderer.send('auth:set-user', name),

  /** Installed app version (Settings "About" row — never hardcode it). */
  getAppVersion: (): Promise<string> => ipcRenderer.invoke('app:version'),

  /** Manual update check (Settings). */
  checkUpdates: (): Promise<{
    state: 'dev' | 'checking' | 'up-to-date' | 'available' | 'downloaded' | 'error'
    version?: string
    message?: string
  }> => ipcRenderer.invoke('updates:check'),

  /** Windows startup registration. Packaged Windows app defaults this on. */
  getAutoLaunch: (): Promise<{
    supported: boolean
    enabled: boolean
    managedByDefault: boolean
    reason?: string
  }> => ipcRenderer.invoke('startup:get-auto-launch'),

  setAutoLaunch: (enabled: boolean): Promise<{
    supported: boolean
    enabled: boolean
    managedByDefault: boolean
    reason?: string
  }> => ipcRenderer.invoke('startup:set-auto-launch', enabled),

  /** Resize the compact window to the active renderer screen's measured height. */
  setCompactWindowHeight: (height: number): void =>
    ipcRenderer.send('window:set-content-height', height),

  /** Keep the native Windows controls legible on the integrated app title bar. */
  setTitleBarTheme: (theme: 'light' | 'dark'): void =>
    ipcRenderer.send('window:set-titlebar-theme', theme),

  /** Interactive Microsoft sign-in via MSAL. Returns user info or null if failed/not configured. */
  signIn: (): Promise<{
    ok: boolean
    name?: string
    email?: string
    error?: string
    /** Post-sign-in voiceprint-store check (FD-2265); absent when sign-in failed. */
    storageAccess?: 'ok' | 'failed' | 'not-configured'
  }> => ipcRenderer.invoke('auth:sign-in'),

  /** Sign out and clear persisted MSAL token cache. */
  signOut: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('auth:sign-out'),

  /** Check whether the user is signed in (or has a persisted cache from a prior session). */
  getAuthStatus: (): Promise<{ signedIn: boolean; email?: string; name?: string }> =>
    ipcRenderer.invoke('auth:status'),

  /** Presentation-only admin capability; the Storage API authorizes every action. */
  getStorageAdminStatus: (): Promise<{ isAdmin: boolean }> =>
    ipcRenderer.invoke('auth:storage-admin-status'),

  /** Current Windows default and communications audio endpoints, if observed. */
  getAudioEndpointSnapshot: (): Promise<AudioEndpointSnapshot | null> =>
    ipcRenderer.invoke('audio-endpoints:get'),

  /** Listen for Windows default/communications audio endpoint changes. */
  onAudioEndpointChanged: (
    callback: (snapshot: AudioEndpointSnapshot) => void
  ): (() => void) => {
    const handler = (_event: IpcRendererEvent, snapshot: AudioEndpointSnapshot): void =>
      callback(snapshot)
    ipcRenderer.on('audio-endpoints:changed', handler)
    return () => ipcRenderer.removeListener('audio-endpoints:changed', handler)
  },

  /** Listen for main→renderer auto-start recording commands. Returns unsubscribe function. */
  onAutoStartRequest: (callback: (data: AutoStartRequest & { attemptId: string }) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, data: AutoStartRequest & { attemptId: string }) => callback(data)
    ipcRenderer.on('recording:auto-start-request', handler)
    return () => {
      ipcRenderer.removeListener('recording:auto-start-request', handler)
    }
  },

  /** Listen for main→renderer auto-stop recording commands. Returns unsubscribe function. */
  onAutoStopRequest: (callback: (data: AutoStopRequest) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, data: AutoStopRequest) => callback(data)
    ipcRenderer.on('recording:auto-stop-request', handler)
    return () => {
      ipcRenderer.removeListener('recording:auto-stop-request', handler)
    }
  },

  /** Notify main process that the auto-recording listeners are mounted and eligible. */
  notifyRecordingReady: (): void => ipcRenderer.send('recording:ready'),

  /** Clear the main-process recording/readiness gate on logout or account switch. */
  notifyRecordingNotReady: (): void => ipcRenderer.send('recording:not-ready'),

  validateRecordingStart: (key: string): Promise<boolean> => ipcRenderer.invoke('recording:validate-start', key),
  /** The keyed ACK may be refused if consent expired while capture was being acquired. */
  notifyRecordingStarted: (key: string): Promise<boolean> => ipcRenderer.invoke('recording:started', key),

  canStartManualRecording: (): Promise<boolean> => ipcRenderer.invoke('recording:can-start-manual'),
  beginManualRecording: (): Promise<string | null> => ipcRenderer.invoke('recording:manual-begin'),
  validateManualRecordingStart: (attemptId: string): Promise<boolean> => ipcRenderer.invoke('recording:manual-validate', attemptId),
  releaseManualRecordingStart: (attemptId: string): void => ipcRenderer.send('recording:manual-release', attemptId),
  /** Deny registration if the attempt was replaced or another capture took over. */
  notifyManualRecordingStarted: (attemptId: string, recording: AutoStartRequest & { title?: string }): Promise<boolean> =>
    ipcRenderer.invoke('recording:manual-started', attemptId, recording),

  /** Tell main that audio capture has ended, before saving or uploading it. */
  notifyCaptureEnded: (recordingKey: string): void => ipcRenderer.send('recording:capture-ended', recordingKey),

  /** Notify main process that recording stopped. The renderer reports what
   *  it ACTUALLY did: `discarded: true` only when it dropped the recording
   *  without uploading (join-trigger false start, spec J4). Main re-arms the
   *  meeting on that report alone — its own send-time `deliver` decision can
   *  be overtaken by an upload already in flight. Omit for a delivered stop. */
  notifyRecordingStopped: (opts: { recordingKey: string; discarded?: boolean }): void => ipcRenderer.send('recording:stopped', opts),

  /** A late failure may only cancel its own pending start. */
  notifyRecordingStartFailed: (key: string): void => ipcRenderer.send('recording:start-failed', key),
  notifyRecordingStopFailed: (message: string): void => ipcRenderer.send('recording:stop-failed', message),

  /** Observe the end of a consented prompted Teams call. */
  onPromptedTeamsCallEnded: (
    callback: (data: PromptedTeamsCallEnded) => void
  ): (() => void) => {
    const handler = (_event: IpcRendererEvent, data: PromptedTeamsCallEnded): void => callback(data)
    ipcRenderer.on('recording:prompted-teams-call-ended', handler)
    return () => ipcRenderer.removeListener('recording:prompted-teams-call-ended', handler)
  },
  /** Pause or resume only the prompted recording with this exact call nonce. */
  onPromptedTeamsControl: (
    callback: (data: { nonce: string; action: 'pause' | 'resume' }) => void
  ): (() => void) => {
    const handler = (_event: IpcRendererEvent, data: { nonce: string; action: 'pause' | 'resume' }): void => callback(data)
    ipcRenderer.on('recording:prompted-teams-control', handler)
    return () => ipcRenderer.removeListener('recording:prompted-teams-control', handler)
  },

  /** Extend the auto-stop by one 10-minute increment (IN-117). Returns the new
   * scheduled end time, or null if there is no active auto-recording. */
  extendRecording: (): Promise<{ endTimeUtc: string } | null> =>
    ipcRenderer.invoke('recording:extend'),

  /** Listen for tray Pause/Resume/Stop commands while an automatic recording is active. */
  onTrayRecordingControl: (
    callback: (action: 'pause' | 'resume' | 'stop') => void
  ): (() => void) => {
    const handler = (_event: IpcRendererEvent, data: { action: 'pause' | 'resume' | 'stop' }) =>
      callback(data.action)
    ipcRenderer.on('recording:tray-control', handler)
    return () => ipcRenderer.removeListener('recording:tray-control', handler)
  },

  /** Mirror the capture pause state for the next tray-menu refresh. */
  notifyRecordingPausedChanged: (paused: boolean): void =>
    ipcRenderer.send('recording:paused-changed', paused),

  /** Listen for the notification chime cue (IN-477): main shows OS toasts
   * silent and the renderer plays the bundled alert sound. Returns unsubscribe. */
  onNotificationChime: (callback: () => void): (() => void) => {
    const handler = (): void => callback()
    ipcRenderer.on('notification:chime', handler)
    return () => ipcRenderer.removeListener('notification:chime', handler)
  },

  /** Listen for extends triggered from the tray menu or toast button (IN-124),
   * so the on-screen countdown updates. Returns unsubscribe. */
  onRecordingEndExtended: (
    callback: (data: { endTimeUtc: string }) => void
  ): (() => void) => {
    const handler = (_event: IpcRendererEvent, data: { endTimeUtc: string }) => callback(data)
    ipcRenderer.on('recording:end-extended', handler)
    return () => ipcRenderer.removeListener('recording:end-extended', handler)
  },

  /** Ask main to show the "email invitees?" toast and start its 2-minute
   *  timer (IN-488). The answer arrives through onInviteeDecision. */
  promptInvitees: (request: InviteePromptRequest): void =>
    ipcRenderer.send('delivery:prompt-invitees', request),

  /** The owner answered on the in-app card: close the toast and cancel the
   *  timer, so the timeout cannot fire "declined" behind their back. */
  closeInviteePrompt: (meetingId: string): void =>
    ipcRenderer.send('delivery:close-invitee-prompt', { meetingId }),

  /** Listen for a toast-button answer or main's timeout. Returns unsubscribe. */
  onInviteeDecision: (callback: (decision: InviteeDecisionMessage) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, decision: InviteeDecisionMessage): void =>
      callback(decision)
    ipcRenderer.on('delivery:invitee-decision', handler)
    return () => ipcRenderer.removeListener('delivery:invitee-decision', handler)
  }
}

export type Api = typeof api

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
