// PPL (attendance day log) through the user's ppl-mcp connector: sign-in with an emailed code, a daily
// check that the sign-in still works, and posting the day log when the user taps Post on a Brain draft.
import { pathToFileURL } from 'node:url'
import { config } from './config.js'

let mod
const ppl = async () => (mod ??= await import(pathToFileURL(config.ppl.path).href))

let state = { ok: null, email: '', name: '', error: '', checkedAt: 0 }
export const status = () => ({ enabled: !!config.ppl.path, ...state })

export async function check () {
  if (!config.ppl.path) return status()
  const m = await ppl()
  try {
    const me = await m.whoAmI()
    state = { ok: true, email: me.email || m.savedEmail(), name: me.name, error: '', checkedAt: Date.now() }
  } catch (e) {
    state = { ok: e.status === 401 ? false : null, email: m.savedEmail(), name: '', error: e.message, checkedAt: Date.now() }
  }
  return status()
}

export async function requestCode (email) {
  const m = await ppl()
  return m.requestCode(email)
}

export async function signIn (email, code) {
  const m = await ppl()
  await m.signIn(email, code)
  return check()
}

export async function timeline (days = 5) {
  const m = await ppl()
  return m.timeline(days)
}

// kind: 'start' or 'end'. location: id or part of a title; defaults to config.ppl.location.
// date (YYYY-MM-DD): end that earlier day instead of today. Checked against PPL right before posting, so a
// day that is already ended (or a start that already happened) is refused instead of posted twice.
// An office location sends the laptop's location and is refused (code PPL_LOCATION) when there is none or it is
// far from that office; unverified: true posts it without one.
export async function post (kind, task, location, date, { unverified = false } = {}) {
  const m = await ppl()
  const args = { task, location: location || config.ppl.location, unverified }
  const days = await m.timeline(10)
  const today = new Date().toLocaleDateString('en-CA')
  const row = days.find(d => String(d.date).slice(0, 10) === (date || today))
  if (kind === 'start') {
    if (date && date !== today) throw new Error('A start-of-day log can only be posted for today')
    if (row?.start_on) throw new Error(`Today was already started on PPL at ${row.start_on}`)
    return m.startDay(args)
  }
  if (!date || date === today) return m.endDay(args)
  if (!row) throw new Error(`PPL has no record for ${date}`)
  if (row.end_on) throw new Error(`${date} was already ended on PPL at ${row.end_on}`)
  if (!row.can_end || !row.duty_id) throw new Error(`PPL does not let ${date} be ended any more`)
  return m.endDay({ ...args, duty_id: row.duty_id })
}
