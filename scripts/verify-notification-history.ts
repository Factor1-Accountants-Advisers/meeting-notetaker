import assert from 'node:assert/strict'
import {
  HISTORY_LIMIT, inviteePromptPresentation, markNotificationsRead, notificationHistoryKey,
  parseNotificationHistory, postCaptureNotification, recordNotification, type NotificationInput
} from '../src/renderer/src/lib/notificationHistory'

const now = Date.UTC(2026, 11, 14)
const notice = {
  state: 'awaiting_invitees' as const,
  meetingId: 'a',
  title: 'Synthetic meeting',
  message: 'provider details not safe to retain',
  invitees: [{ name: 'Hidden', email: 'hidden@example.test' }]
}
const input = postCaptureNotification(notice, now)
assert.equal(input.id, 'capture:a:awaiting_invitees')
assert.doesNotMatch(JSON.stringify(input), /Hidden|provider details|example\.test/)
const initial = recordNotification([], input)
assert.equal(initial[0].read, false)
const read = markNotificationsRead(initial, input.id)
assert.equal(read[0].read, true)
assert.strictEqual(recordNotification(read, { ...input, occurredAt: now + 5 }), read)
const delivered = recordNotification(read, postCaptureNotification({ ...notice, state: 'ready' }, now + 6))
assert.equal(delivered[0].tone, 'success')
assert.equal(delivered[0].read, false)
assert.equal(delivered[1].read, true)
assert.deepEqual(parseNotificationHistory(JSON.stringify(markNotificationsRead(delivered)), now), markNotificationsRead(delivered))
assert.deepEqual(parseNotificationHistory('bad json', now), [])
assert.deepEqual(parseNotificationHistory(JSON.stringify([null, {}, { ...input, read: 'no' }]), now), [])
assert.deepEqual(parseNotificationHistory(JSON.stringify(initial), now + 31 * 864e5), [])
const many = Array.from({ length: HISTORY_LIMIT + 2 }, (_, i): NotificationInput => ({
  ...input, id: `different:${i}`, occurredAt: now + i
})).reduce(recordNotification, [])
assert.equal(many.length, HISTORY_LIMIT)
assert.equal(many[0].id, `different:${HISTORY_LIMIT + 1}`)
assert.notEqual(notificationHistoryKey('one@example.test'), notificationHistoryKey('two@example.test'))
assert.equal(notificationHistoryKey(' ONE@EXAMPLE.TEST '), notificationHistoryKey('one@example.test'))

assert.equal(inviteePromptPresentation(true, true, true), 'in-app')
assert.equal(inviteePromptPresentation(false, true, true), 'toast')
assert.equal(inviteePromptPresentation(true, false, true), 'toast')
assert.equal(inviteePromptPresentation(true, true, false), 'toast')
console.log('Notification history and invitee presentation verification passed')
