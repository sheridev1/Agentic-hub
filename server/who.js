// Who wrote a message in a chat: the user, or Agent Hub. Both reach a session as "user" messages, and the session's own
// record keeps no difference, so what Agent Hub sends carries a mark. Messages from before the mark (25 Dec 2026) are
// told by how Agent Hub's prompts start.
export const MARK = '<agent-hub-message/>'

// [how it starts, what the chat page calls it]
const KNOWN = [
  [/^Ticket [A-Z][A-Z0-9]*-\d+ /, 'Task instructions'],
  [/^New review comments on /, 'New review comments handed over'],
  [/^Work on the user's open PR /, 'Task instructions'],
  [/^(Carry on with the task|Try again: |The user stopped all builders)/, 'Asked to carry on'],
  [/^The user tapped /, 'Asked to carry on'],
  [/^Agent Hub restarted while /, 'Asked to carry on after a restart'],
  [/^You ended without calling /, 'Reminded to hand in the result'],
  [/^The user wrote to you after your answer/, 'Reminded to update the answer'],
  [/^.{1,120}? asked the user (in a direct message|in .{1,120}?) on Google Chat/, 'Message handed over'],
  [/^.{1,120}? mentioned the user in a Jira comment on /, 'Jira comment handed over'],
  [/^.{1,120}? wrote more in the same Google Chat conversation:/, 'More messages handed over'],
  [/^The user asks( \(|:| ·)/, 'Question handed over'],
  [/^Triage this unassigned /, 'Ticket handed over for triage'],
  [/^This is a fresh Brain session /, 'Day so far handed over'],
  [/^Post this comment on /, 'Comment handed over'],
  [/^(Another Claude session sent a message|<agent-message|<task-notification|<(command-|local-command|system-reminder)|Caveat: )/, 'Background update']
]
const label = t => KNOWN.find(([re]) => re.test(t))?.[1] || ''

// raw: a message as the session got it. text: without the mark, Agent Hub's summary and its notes in front.
// auto: '' when the user wrote it, else what to call it. stopped: the SDK's own "interrupted" line.
export function readMessage (raw) {
  let s = String(raw || '').replace(/^\s*<agent-hub-summary>[\s\S]*?<\/agent-hub-summary>\s*/, '').trimStart()
  while (s.startsWith('[Agent Hub, not the user]')) { const i = s.indexOf('\n\n'); s = i < 0 ? '' : s.slice(i + 2).trimStart() }
  const marked = s.startsWith(MARK)
  if (marked) s = s.slice(MARK.length)
  s = s.trim()
  return { text: s, auto: label(s) || (marked ? 'Instructions from Agent Hub' : ''), stopped: /^\[Request interrupted/.test(s) }
}
