// Path globs as the learner writes them in a lesson's area: src/modules/**, src/{frontend,modules/*/frontend}/**,
// src/frontend/**/maps/**. ** spans folders, * and ? stay inside one, {a,b} is either. A plain folder matches what is in it.
// No side effects, so scripts/lessons.mjs can use it without starting anything.

function expand (glob) {
  const m = glob.match(/^(.*?)\{([^{}]*)\}(.*)$/)
  return m ? m[2].split(',').flatMap(alt => expand(m[1] + alt + m[3])) : [glob]
}

function toRegex (glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      i++
      if (glob[i + 1] === '/') { i++; re += '(?:.*/)?' } else re += '.*'
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'i')
}

const cache = new Map()
export function matches (area, file) {
  if (!area) return true // no area: the whole repo
  const f = String(file).replace(/\\/g, '/').replace(/^\.\//, '')
  let res = cache.get(area)
  if (!res) {
    res = expand(area.trim().replace(/\\/g, '/').replace(/^\.\//, '')).map(g => /[*?]/.test(g) ? toRegex(g) : toRegex(`${g.replace(/\/$/, '')}/**`))
    cache.set(area, res)
  }
  return res.some(r => r.test(f))
}

// The lessons for a role that apply to these files: the ones for the whole repo, and the ones whose area matches one of
// them. Most useful first (hits and catches, then the newest).
export function lessonsFor (lessons, role, files = []) {
  return lessons
    .filter(l => l.for.includes(role) && (!l.area || files.some(f => matches(l.area, f))))
    .sort((a, b) => (b.hits + b.caught) - (a.hits + a.caught) || (b.seenAt || b.at) - (a.seenAt || a.at))
}
