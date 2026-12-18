import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatCooldown, formatDubaiDateTime } from '../dist/server/shared/display-time.js'

test('uses Dubai calendar dates and uppercase AM/PM, including midnight and noon', () => {
  assert.equal(formatDubaiDateTime('2026-12-05T15:15:32.938Z'), '5 Dec 2026, 7:15 PM')
  assert.equal(formatDubaiDateTime('2026-12-05T20:04:00Z'), '6 Dec 2026, 12:04 AM')
  assert.equal(formatDubaiDateTime('2026-12-05T08:05:00Z'), '5 Dec 2026, 12:05 PM')
  assert.equal(formatDubaiDateTime('2026-12-05T01:07:00+01:00'), '5 Dec 2026, 4:07 AM')
  assert.equal(formatDubaiDateTime(null), null)
  assert.equal(formatDubaiDateTime('invalid'), null)
})

test('formats remaining cooldown as a duration', () => {
  assert.equal(formatCooldown(125), '2m 5s')
  assert.equal(formatCooldown(17), '17s')
  assert.equal(formatCooldown(-1), '0s')
})
