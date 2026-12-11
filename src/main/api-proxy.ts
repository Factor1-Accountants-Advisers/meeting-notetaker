import { app, ipcMain } from 'electron'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { gzipSync } from 'zlib'
import {
  getCurrentUser,
  getCurrentUserEmail,
  getCurrentUserOid,
  getGraphAccessToken,
  getStorageApiAccessToken
} from './auth-session'
import { GRAPH_EMAIL_SCOPES, GRAPH_SHAREPOINT_SCOPES } from './auth-msal'
import {
  isPipelineKickRoute,
  isStorageRoute,
  loggablePath,
  timeoutMsFor,
  type ApiRequest
} from './api-request-policy'
import { logger } from './logger'
import { requestAutoStartDraft } from './recording-ipc'
import { isStorageApiEnabled, storageIdentityHeaders } from './storage-api-identity'

// All backend traffic goes through the main process: the renderer never holds
// credentials or talks to the network directly (thin-client rule). Entra ID
// tokens will be attached here once auth lands.
const API_BASE = process.env.MN_API_BASE ?? 'http://127.0.0.1:8787'

// Last slice of main.log shipped with a problem report (gzipped in transit).
// Big enough to span days of logging; log text gzips ~10:1, comfortably under
// the backend's 3MB attachment cap (pathological content is dropped there,
// never failing the report).
const LOG_ATTACHMENT_TAIL_BYTES = 4 * 1024 * 1024

function parseBody(text: string): unknown {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export function registerApiProxyIpc(): void {
  ipcMain.handle('api:request', (_event, req: ApiRequest) => {
    const actor = getCurrentUser()
    if (req.recordingStartAttemptId === undefined) return requestBackend(req, actor)
    if (req.method === 'POST' && req.path === '/api/v1/meetings') {
      const owner = JSON.stringify([getCurrentUserOid(), getCurrentUserEmail(), actor])
      const draft = requestAutoStartDraft(req.recordingStartAttemptId, owner, () => requestBackend(req, actor))
      if (draft) return draft
    }
    return { ok: false, status: 409, body: null }
  })

  async function requestBackend(req: ApiRequest, actor: string) {
    const path = loggablePath(req.path)
    const timeoutMs = timeoutMsFor(req)
    logger().info('[api-proxy] request', { method: req.method, path, timeoutMs })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers: Record<string, string> = { 'X-MN-User': actor }
      if (req.body !== undefined) headers['content-type'] = 'application/json'

      // Inject Graph token for email endpoints (IN-93: delegated Mail.Send) and
      // SharePoint delivery (Phase 4: delegated Files.ReadWrite).
      if (req.path.includes('/email') && req.method === 'POST') {
        const token = await getGraphAccessToken(GRAPH_EMAIL_SCOPES)
        if (token) headers['X-MN-Graph-Token'] = token
      }
      if (req.path.includes('/sharepoint') && req.method === 'POST') {
        const token = await getGraphAccessToken(GRAPH_SHAREPOINT_SCOPES)
        if (token) headers['X-MN-Graph-Token'] = token
      }

      // IN-383: audio upload / pipeline retry carry a Graph token so the
      // backend can fetch the SharePoint company context file during
      // generation. Missing token is fine — context degrades to absent.
      if (isPipelineKickRoute(req)) {
        const token = await getGraphAccessToken(GRAPH_SHAREPOINT_SCOPES)
        if (token) headers['X-MN-Graph-Token'] = token
      }

      // IN-473: inject Graph token, user email, and recent log context.
      if (req.path.includes('/report-problem') && req.method === 'POST') {
        const token = await getGraphAccessToken(GRAPH_EMAIL_SCOPES)
        if (token) headers['X-MN-Graph-Token'] = token
        headers['X-MN-User-Email'] = getCurrentUserEmail() ?? ''
        try {
          const logPath = join(app.getPath('userData'), 'logs', 'main.log')
          if (existsSync(logPath)) {
            const raw = readFileSync(logPath)
            const lines = raw.toString('utf-8').split('\n').slice(-30)
            headers['X-MN-Recent-Logs'] = Buffer.from(lines.join('\n'), 'utf-8').toString('base64')
            // The 30-line excerpt above misses most incidents (both 25 Aug
            // field diagnoses sat thousands of lines earlier), so the full
            // tail rides in the body as a gzip attachment. 4MB of log text
            // gzips to a few hundred KB — far under Graph's inline
            // attachment ceiling; the backend drops anything oversized
            // rather than failing the report.
            const tail =
              raw.length > LOG_ATTACHMENT_TAIL_BYTES
                ? raw.subarray(raw.length - LOG_ATTACHMENT_TAIL_BYTES)
                : raw
            req.body = {
              ...((req.body as Record<string, unknown> | undefined) ?? {}),
              log_gz_b64: gzipSync(tail).toString('base64')
            }
          }
        } catch {
          // Best-effort; report still sends without logs.
        }
      }

      // IN-476: email remains the local person key; Entra oid is the central
      // Storage API key. The renderer sees neither the token nor these headers.
      if (isStorageRoute(req)) {
        const scope = process.env.MN_STORAGE_API_SCOPE
        const token =
          scope && isStorageApiEnabled(process.env)
            ? await getStorageApiAccessToken(scope)
            : null
        Object.assign(
          headers,
          storageIdentityHeaders({
            email: getCurrentUserEmail(),
            oid: getCurrentUserOid(),
            accessToken: token ?? undefined
          })
        )
      }

      const res = await fetch(`${API_BASE}${req.path}`, {
        method: req.method,
        headers,
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        signal: controller.signal
      })
      const text = await res.text()
      if (!res.ok) {
        logger().warn('[api-proxy] backend returned non-ok response', {
          method: req.method,
          path,
          status: res.status,
          // Error details (e.g. FastAPI's {"detail": ...}) never reach main.log
          // otherwise; report-problem only carries this log, so keep an excerpt.
          body: text.slice(0, 500)
        })
      }
      return { ok: res.ok, status: res.status, body: parseBody(text) }
    } catch (err) {
      const aborted = controller.signal.aborted
      logger().warn('[api-proxy] backend request failed', {
        method: req.method,
        path,
        timeoutMs,
        aborted,
        message: aborted ? `Backend request timed out after ${timeoutMs}ms` : err instanceof Error ? err.message : String(err)
      })
      // Backend not running / wedged / unreachable — renderer keeps the local recording and exposes retry.
      return { ok: false, status: aborted ? 408 : 0, body: null }
    } finally {
      clearTimeout(timer)
    }
  }
}
