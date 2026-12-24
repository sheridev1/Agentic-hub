// Before a builder starts on a ticket: is it built already? In Dec 2026 one ticket was started that was finished in
// another ticket's PR, and one was fixed a second time. Looks in Bitbucket (PRs that name the ticket, or whose branch has its commits),
// in git (branches and commits, whatever the branch is called) and at the ticket's Jira status. Read-only, no tokens.
import * as bitbucket from './bitbucket.js'
import { jiraStage } from './board.js'
import * as git from './git.js'

const PAST_DEV = ['review', 'testing', 'merge', 'shipping', 'done']
const n = (x, one) => `${x} ${one}${x === 1 ? '' : 's'}`

export async function findExisting (repo, { key, status = '', category = '' }, { connect = bitbucket.connect } = {}) {
  const names = new RegExp(`(^|[^a-z0-9])${key}([^0-9]|$)`, 'i')
  const unchecked = []
  await git.fetchRemote(repo).catch(() => unchecked.push('the newest branches (git fetch failed)'))
  const w = await git.ticketWork(repo, key).catch(() => { unchecked.push('git'); return { branches: [], elsewhere: [], merged: [] } })
  const prs = []
  try {
    const bb = await connect(repo)
    const add = l => l.forEach(p => { if (['OPEN', 'MERGED'].includes(p.state) && !prs.some(x => x.id === p.id)) prs.push({ id: p.id, title: p.title, state: p.state, branch: p.source?.branch?.name || '', by: p.author?.display_name || '', url: p.links?.html?.href || '' }) })
    add((await bb.pullRequestsNaming(key)).filter(p => names.test(`${p.title} ${p.source?.branch?.name || ''}`)))
    for (const b of w.elsewhere) add(await bb.pullRequestsFrom(b.branch))
  } catch { unchecked.push('Bitbucket') }
  return {
    key,
    prs,
    branches: w.branches,
    elsewhere: w.elsewhere,
    merged: w.merged.filter(l => names.test(l)), // the ticket in the subject, not only mentioned in the text
    status: PAST_DEV.includes(jiraStage(status, category)) ? status : '',
    unchecked
  }
}

// What was found, a line each. A branch named after the ticket with no PR, and the Jira status alone, count only when
// the task started by itself: when the user taps Start, they mean to go on with that branch.
export function describe (f, { auto = false } = {}) {
  const out = f.prs.map(p => `PR #${p.id} "${p.title.slice(0, 90)}"${p.by ? ` by ${p.by}` : ''} is ${p.state === 'OPEN' ? 'open' : 'merged'}`)
  const covered = b => f.prs.some(p => p.branch === b.branch)
  for (const b of f.elsewhere) out.push(`${n(b.count, 'commit')} for ${f.key} on ${b.branch}, latest: ${b.commits[0]}`)
  if (f.merged.length && !f.prs.some(p => p.state === 'MERGED')) out.push(`Already merged: ${f.merged[0]}`)
  if (auto || out.length) for (const b of f.branches) if (!covered(b)) out.push(`${n(b.count, 'commit')} on ${b.branch}, latest: ${b.commits[0]}`)
  if (f.status && (auto || out.length)) out.push(`Jira says ${f.status}`)
  return out
}
