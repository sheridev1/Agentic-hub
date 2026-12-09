// Pipeline watcher: follows the pipeline and preview link of each of your open PRs (see watcher.js).
// A PR pipeline whose deployment step was halted because another pipeline was deploying to the same
// environment (v5-preview is shared by every PR) stays halted until someone presses Resume, even after
// the environment frees up. This presses it for you once the environment's lock is open again.
import { hooks } from './agent.js'
import * as bitbucket from './bitbucket.js'
import { config } from './config.js'
import { append } from './store.js'
import { clip, createWatcher, prHead } from './watcher.js'

export const MARK = '🚦 Pipeline watcher' // also matched in web/src/components/MessageItem.vue
const opts = config.pipelineWatch
const repo = config.repos.find(r => r.name === opts.repo)
const ticketRe = new RegExp(opts.ticketPattern)
const MAX_RESUMES = 3 // per halted pipeline, in case it keeps getting halted again
const CONCURRENT = 'pipeline_step_halted_reason_concurrent_deployment'
const DONE = { SUCCESSFUL: 'passed', FAILED: '**failed**', STOPPED: 'was stopped' }
const ACCESS_NOTICE = 'Your Git login for Bitbucket cannot read Pipelines, so I can only spot pipelines that look stuck, not resume them. To let me resume them, add an Atlassian API token with pipeline scopes to .env (see README → Bitbucket access) and restart Agent Hub.'

// Any answer below 500 means something is serving the preview (it may still ask you to sign in).
export async function isUp (url) {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15e3) })
    await res.body?.cancel()
    return res.status < 500
  } catch {
    return false
  }
}

export const buildOf = s => Number(s?.url?.match(/\/pipelines\/results\/(\d+)/)?.[1]) || null
export const previewOf = pr => {
  const ticket = (pr.source?.branch?.name || '').match(ticketRe)?.[0]?.toLowerCase() || ''
  const optOut = pr.draft || /\[no-preview\]/i.test(pr.title || '')
  return opts.previewUrl && ticket && !optOut ? opts.previewUrl.replace('{ticket}', ticket) : ''
}
const pipeLink = e => `[#${e.build}](${e.pipelineUrl})`
const envName = h => h.reason?.environment?.name || 'the environment'

// The PR's latest pipeline, from its build statuses (readable without Pipelines access).
export function latestStatus (statuses, commit) {
  const pipes = statuses.filter(buildOf).sort((a, b) => Date.parse(b.updated_on) - Date.parse(a.updated_on))
  return pipes.find(s => commit && s.commit?.hash?.startsWith(commit)) || pipes[0] || null
}

async function scan ({ prev: prevAll, initial, memo }) {
  const bb = await bitbucket.connect(repo)
  const open = await bb.openPullRequests(opts.roles)
  // One call that both tells whether this login can use Pipelines and gives each environment's lock.
  const envs = await bb.environments().catch(e => e.status === 403 ? null : Promise.reject(e))
  const access = !!envs
  const lockOpen = env => (envs?.find(e => e.uuid === env?.uuid) || env)?.lock?.name === 'OPEN'
  const claimed = new Set() // environments a resume in this scan has just taken
  memo.resumes ||= {}

  async function resume (h) {
    try {
      await bb.startStep(h.uuid, h.step)
      return 'resumed'
    } catch (e) {
      // Fallback if Bitbucket ever drops the Resume endpoint: run the PR's pipeline again, then stop the halted one.
      if (![400, 404, 405].includes(e.status) || h.target?.type !== 'pipeline_pullrequest_target') throw e
      const t = h.target
      const run = await bb.runPipeline({
        type: t.type,
        source: t.source,
        destination: t.destination,
        destination_commit: { hash: t.destination_commit?.hash },
        commit: { type: 'commit', hash: t.commit?.hash },
        pullrequest: { id: String(t.pullrequest?.id) },
        selector: t.selector
      })
      await bb.stopPipeline(h.uuid).catch(() => {})
      return `re-ran as #${run?.build_number}`
    }
  }

  const sections = []
  const next = {}
  let resumed = 0
  for (const pr of open) {
    const prev = prevAll[pr.id] || {}
    const branch = pr.source?.branch?.name || ''
    const ticket = branch.match(ticketRe)?.[0]?.toLowerCase() || ''
    const optOut = pr.draft || /\[no-preview\]/i.test(pr.title || '')
    const preview = opts.previewUrl && ticket && !optOut ? opts.previewUrl.replace('{ticket}', ticket) : ''
    const st = latestStatus(await bb.statuses(pr.id), pr.source?.commit?.hash)
    const entry = {
      title: pr.title,
      url: pr.links?.html?.href,
      ticket,
      preview,
      previewUp: preview ? await isUp(preview) : null,
      build: buildOf(st),
      pipelineUrl: st?.url || '',
      state: st?.state || 'NONE', // INPROGRESS, SUCCESSFUL, FAILED, STOPPED, then HALTED and STUCK below
      action: ''
    }
    next[pr.id] = entry
    const lines = []

    // A halted pipeline's commit status reads STOPPED, not INPROGRESS (seen on #23081 and #23037: the pipeline is
    // IN_PROGRESS/HALTED, its PR's build status STOPPED), so a STOPPED one is looked at too, until the pipeline itself
    // says it has ended (memo.ended, so a really stopped pipeline is read once)
    memo.ended ||= {}
    const look = access && entry.build && (entry.state === 'INPROGRESS' || (entry.state === 'STOPPED' && !memo.ended[entry.build]))
    if (look) {
      const p = await bb.pipeline(entry.build)
      if (p?.state?.name === 'COMPLETED') memo.ended[entry.build] = Date.now()
      if (p?.state?.stage?.name === 'HALTED') {
        const step = (await bb.steps(p.uuid)).find(s => s.state?.stage?.name === 'HALTED')
        const h = { uuid: p.uuid, step: step?.uuid, stepName: step?.name || 'a step', reason: step?.state?.stage?.reason, target: p.target }
        entry.state = 'HALTED'
        const tries = memo.resumes[h.uuid]?.n || 0
        const envKey = h.reason?.environment?.uuid
        const at = `at “${h.stepName.replace(/\s*\(.*\)$/, '')}”`
        if (h.reason?.type !== CONCURRENT || !h.step) {
          entry.action = 'manual'
          if (prev.action !== 'manual' || prev.build !== entry.build) lines.push(`- Pipeline ${pipeLink(entry)} is halted ${at} for a reason I don't resume automatically (${h.reason?.type?.replace(/^pipeline_step_halted_reason_/, '').replace(/_/g, ' ') || 'unknown'}). Open it to see why.`)
        } else if (!opts.autoResume) {
          entry.action = 'off'
          if (prev.state !== 'HALTED' || prev.build !== entry.build) lines.push(`- Pipeline ${pipeLink(entry)} is halted ${at}: another pipeline was deploying to ${envName(h)}. Auto-resume is off, so open it and press Resume.`)
        } else if (tries >= MAX_RESUMES) {
          entry.action = 'gave-up'
          if (prev.action !== 'gave-up') lines.push(`- Pipeline ${pipeLink(entry)} got halted again after ${tries} resumes, so I stopped retrying. Open it and press Resume when ${envName(h)} is free.`)
        } else if (claimed.has(envKey) || !lockOpen(h.reason?.environment)) {
          entry.action = 'waiting'
          if (prev.action !== 'waiting' || prev.build !== entry.build) lines.push(`- Pipeline ${pipeLink(entry)} is halted ${at}: another pipeline is deploying to ${envName(h)}. I'll resume it as soon as that finishes.`)
        } else {
          memo.resumes[h.uuid] = { n: tries + 1, at: Date.now() }
          try {
            const how = await resume(h)
            append('audit.jsonl', { ts: Date.now(), tool: 'Pipeline watcher', input: `PR #${pr.id}: pipeline #${entry.build} halted at ${h.stepName}, ${envName(h)} free → ${how}`, decision: 'auto' })
            claimed.add(envKey)
            entry.action = 'resumed'
            resumed++
            lines.push(`- Pipeline ${pipeLink(entry)} was halted ${at} because another pipeline was deploying to ${envName(h)}. That deployment has finished, so I **${how}**.`)
          } catch (e) {
            entry.action = 'error'
            lines.push(`- Pipeline ${pipeLink(entry)} is halted ${at} and I could not resume it: ${e.message}`)
          }
        }
      }
    }
    if (entry.state === 'INPROGRESS' && !access && st && Date.now() - Date.parse(st.updated_on) > opts.stuckMinutes * 60e3) {
      entry.state = 'STUCK'
      if (prev.state !== 'STUCK' || prev.build !== entry.build) lines.push(`- Pipeline ${pipeLink(entry)} has been running for over ${opts.stuckMinutes} min, so it is probably halted. Open it and press Resume.`)
    }

    const changed = entry.build !== prev.build || entry.state !== prev.state
    if (DONE[entry.state] && (initial || changed)) lines.push(`- Pipeline ${pipeLink(entry)} ${DONE[entry.state]}${entry.state === 'FAILED' ? `. [Open it](${entry.pipelineUrl})` : ''}.`)
    if (initial && ['INPROGRESS', 'NONE'].includes(entry.state)) lines.push(entry.build ? `- Pipeline ${pipeLink(entry)} is running.` : '- No pipeline yet.')
    // a passing pipeline with its preview up: the Brain's QA agent can check it against the ticket
    if (entry.state === 'SUCCESSFUL' && entry.previewUp && (prev.state !== 'SUCCESSFUL' || prev.build !== entry.build || !prev.previewUp)) {
      hooks.emit('preview_ready', { pr: pr.id, title: pr.title, branch, preview, build: entry.build, url: entry.url })
    }
    const deploying = ['INPROGRESS', 'HALTED', 'STUCK'].includes(entry.state)
    if (preview && (initial || (entry.previewUp !== prev.previewUp && (entry.previewUp || !deploying)))) {
      lines.push(entry.previewUp ? `- Preview is live: ${preview}` : `- Preview ${preview} is down${prev.previewUp ? ' (previews expire after a day; it may need a new deploy)' : ''}.`)
    } else if (initial && !preview) {
      lines.push(`- No preview: ${optOut ? 'draft or [no-preview] in the title' : 'no ticket key in the branch name'}.`)
    }
    if (lines.length) sections.push({ id: pr.id, text: `${prHead(pr.id, entry)}\n${lines.join('\n')}` })
  }

  for (const [uuid, r] of Object.entries(memo.resumes)) if (Date.now() - r.at > 2 * 864e5) delete memo.resumes[uuid]
  for (const [build, at] of Object.entries(memo.ended)) if (Date.now() - at > 7 * 864e5) delete memo.ended[build]
  const notice = access ? '' : ACCESS_NOTICE
  if (!sections.length) return { prs: next, notice }
  const head = initial
    ? `${MARK} · started watching pipelines and previews of ${open.length} open PR${open.length === 1 ? '' : 's'}`
    : resumed ? `${MARK} · resumed ${resumed} halted pipeline${resumed === 1 ? '' : 's'}`
      : `${MARK} · updates on ${sections.length} PR${sections.length === 1 ? '' : 's'}`
  const tail = initial && !access ? `\n\n_${ACCESS_NOTICE}_` : ''
  return { prs: next, notice, message: clip(`${head}\n\n${sections.map(s => s.text).join('\n\n')}${tail}`, 40_000), ids: sections.map(s => s.id) }
}

const watcher = createWatcher({
  key: 'pipewatch',
  title: 'Pipeline Watch',
  opts,
  repo,
  failTitle: 'Pipeline watcher cannot check Bitbucket',
  updateTitle: 'Pipeline update',
  scan,
  view: p => ({ ticket: p.ticket, preview: p.preview, previewUp: p.previewUp, build: p.build, pipelineUrl: p.pipelineUrl, state: p.state, action: p.action })
})

export const { status, setEnabled, check, start } = watcher
