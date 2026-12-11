import assert from 'node:assert/strict'
import {
  BLOB_DELIVERY_FALLBACK,
  BLOB_DELIVERY_SLOW_POLL_AFTER_MS,
  BLOB_DELIVERY_TAKING_LONGER,
  blobDeliveryNotice
} from '../src/renderer/src/lib/feedback'

// The feedback seam: what the user is told about background work, lifted out of
// App.tsx so it can be reasoned about (and later restyled) in one place.
//
// These assertions pin the current, shipped wording. They exist so the
// extraction into lib/feedback.ts is provably mechanical: if a string, a
// fallback, or the retrying rule changes here, the change was deliberate.

const uploaded = { blob_status: 'uploaded' as const, blob_error_message: null, blob_error_code: null }
const pending = { blob_status: 'pending' as const, blob_error_message: null, blob_error_code: null }
const failed = { blob_status: 'failed' as const, blob_error_message: null, blob_error_code: null }

// ---- identity passthrough ---------------------------------------------------
{
  const notice = blobDeliveryNotice('m-1', 'Board meeting', uploaded, false)
  assert.equal(notice.meetingId, 'm-1')
  assert.equal(notice.title, 'Board meeting')
  assert.equal(notice.status, 'uploaded')
}

// ---- uploaded ---------------------------------------------------------------
{
  const notice = blobDeliveryNotice('m-1', 'Board meeting', uploaded, false)
  assert.equal(notice.message, 'Meeting record saved to secure storage.')
  assert.equal(notice.errorCode, null, 'a successful save carries no error code')
  assert.equal(notice.retrying, false)
}

// ---- pending ----------------------------------------------------------------
{
  const notice = blobDeliveryNotice('m-1', 'Board meeting', pending, false)
  assert.equal(notice.message, 'Saving meeting record to secure storage…')
  assert.equal(notice.retrying, false, 'the retry spinner only shows for an in-flight retry')
}

{
  const notice = blobDeliveryNotice('m-1', 'Board meeting', pending, true)
  assert.equal(notice.retrying, true)
  assert.equal(notice.message, 'Saving meeting record to secure storage…')
}

{
  const notice = blobDeliveryNotice('m-1', 'Board meeting', pending, false, 'Re-uploading…')
  assert.equal(notice.message, 'Re-uploading…', 'a caller-supplied pending line wins')
}

{
  // An already-uploaded meeting is never "still retrying", even if the caller
  // still has its retry flag set.
  const notice = blobDeliveryNotice('m-1', 'Board meeting', uploaded, true)
  assert.equal(notice.retrying, false)
}

// ---- failed -----------------------------------------------------------------
{
  const notice = blobDeliveryNotice(
    'm-1',
    'Board meeting',
    { blob_status: 'failed', blob_error_message: 'Blob write was rejected.', blob_error_code: 'blob_rejected' },
    false
  )
  assert.equal(notice.message, 'Blob write was rejected.', "the backend's explanation wins")
  assert.equal(notice.errorCode, 'blob_rejected')
}

{
  const notice = blobDeliveryNotice('m-1', 'Board meeting', failed, false)
  assert.equal(notice.message, BLOB_DELIVERY_FALLBACK)
  assert.equal(notice.errorCode, null)
}

{
  // A failed retry is not a pending retry: the retrying flag must not keep a
  // spinner alive next to an error.
  const notice = blobDeliveryNotice('m-1', 'Board meeting', failed, true)
  assert.equal(notice.retrying, false)
}

// ---- the slow-upload thresholds move with the notice -------------------------
assert.equal(BLOB_DELIVERY_SLOW_POLL_AFTER_MS, 600_000, 'ten minutes before "taking longer"')
assert.ok(
  BLOB_DELIVERY_TAKING_LONGER.startsWith('Secure storage is taking longer'),
  'the slow line keeps its reassurance wording'
)

console.log('verify-feedback-notice: ok')
