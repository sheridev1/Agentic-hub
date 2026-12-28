// The boxing match between the manager and an agent: the rules only (scene.js draws it). A game, nothing else: the
// agent's real work goes on in its chat meanwhile.
// You: a punch, or hold the guard. The agent draws back before it hits (WINDUP), so you can see it coming: a guarded
// hit costs little and leaves it dizzy, and then your punches count double. After a few punches in a row it covers up.
export const WINDUP = 0.6
const REACH = 0.34 // seconds between your punches
export function createFight (random = Math.random) {
  const f = { me: 100, foe: 100, winner: '', guard: false, foeDoes: 'ready', left: 1.4, rest: 0, row: 0, sinceHit: 9 }
  const set = (does, left) => { f.foeDoes = does; f.left = left }
  const pause = () => 0.6 + random() * 0.9
  const over = () => { if (f.winner || (f.me > 0 && f.foe > 0)) return; f.winner = f.foe <= 0 ? 'me' : 'foe'; f.guard = false }
  // what came of it: '' when you could not punch, else 'hit' | 'big' | 'guarded'
  f.punch = () => {
    if (f.winner || f.guard || f.rest > 0) return ''
    f.rest = REACH
    if (f.foeDoes === 'guard') { f.foe = Math.max(0, f.foe - 1); over(); return 'guarded' }
    const big = f.foeDoes === 'dizzy'
    f.foe = Math.max(0, f.foe - Math.round((big ? 12 : 6) + random() * 2))
    f.row = f.sinceHit < 1 ? f.row + 1 : 1
    f.sinceHit = 0
    if (!big && f.row >= 3 && f.foeDoes === 'ready') { f.row = 0; set('guard', 1.1) }
    over()
    return big ? 'big' : 'hit'
  }
  f.block = on => { f.guard = !!on && !f.winner }
  // moves the clock on; returns the agent's punch when it lands: '' | 'hit' | 'guarded'
  f.step = dt => {
    if (f.winner) return ''
    f.rest = Math.max(0, f.rest - dt)
    f.sinceHit += dt
    f.left -= dt
    if (f.left > 0) return ''
    if (f.foeDoes === 'ready' || f.foeDoes === 'guard') { set('windup', WINDUP); return '' }
    if (f.foeDoes === 'dizzy' || f.foeDoes === 'strike') { set('ready', pause()); return '' }
    // the windup is over: here it comes
    if (f.guard) { f.me = Math.max(0, f.me - 2); set('dizzy', 1.2); over(); return 'guarded' }
    f.me = Math.max(0, f.me - Math.round(11 + random() * 5))
    set('strike', 0.3)
    over()
    return 'hit'
  }
  return f
}
