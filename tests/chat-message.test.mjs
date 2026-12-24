// A Chat message with an empty text still says something: a Meet link, a call, a forwarded message, a file.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setup } from './helpers.mjs'

setup()
const { messageSays } = await import('../mcp/gchat.js')
const link = (richLinkType, uri, meetSpaceLinkData) => ({ formattedText: '\n', annotations: [{ type: 'RICH_LINK', richLinkMetadata: { uri, richLinkType, meetSpaceLinkData } }] })

test('a meeting link and a call are told apart', () => {
  assert.equal(messageSays(link('MEET_SPACE', 'https://meet.google.com/abc-defg-hij', { type: 'MEETING' })), '(sent a Google Meet meeting link) https://meet.google.com/abc-defg-hij')
  assert.match(messageSays(link('MEET_SPACE', 'https://meet.google.com/abc', { type: 'HUDDLE', huddleStatus: 'ENDED' })), /called in Chat, the call has ended/)
  assert.match(messageSays(link('CALENDAR_EVENT', 'https://calendar.google.com/x')), /a calendar invite/)
})
test('a forwarded message brings its text and who wrote it', () => {
  assert.equal(messageSays({ formattedText: '\n', quotedMessageMetadata: { quoteType: 'FORWARD', quotedMessageSnapshot: { sender: 'Support', text: 'Please check FM-1' } } }), '(forwarded a message from Support) "Please check FM-1"')
})
test('plain text stays as it is, a link in it is not repeated, and nothing is nothing', () => {
  const m = link('MEET_SPACE', 'https://meet.google.com/abc', { type: 'MEETING' })
  assert.equal(messageSays({ ...m, text: 'join https://meet.google.com/abc' }), 'join https://meet.google.com/abc')
  assert.equal(messageSays({ text: 'hi', attachment: [{ contentName: 'a.png' }] }), 'hi\n(sent a.png)')
  assert.equal(messageSays({ formattedText: '\n' }), '')
})
