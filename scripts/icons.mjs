// Writes web/src/icons.js: the line icons the pages use, taken from Tabler Icons (MIT).
//   npm pack @tabler/icons && tar xzf tabler-icons-*.tgz && node scripts/icons.mjs package/icons/outline
// Pages keep asking for icons by their Material name; a name that is not here falls back to the Material font.
import fs from 'node:fs'
import path from 'node:path'

const MAP = {
  account_circle: 'user-circle', approval_done: 'circle-check', arrow_back: 'arrow-left', arrow_forward: 'arrow-right', arrow_upward: 'arrow-up', arrow_downward: 'arrow-down', arrow_drop_down: 'chevron-down',
  apartment: 'building', attach_file: 'paperclip', badge: 'id-badge-2', bedtime: 'moon', block: 'ban', bug_report: 'bug', build: 'tool', call_split: 'git-fork', campaign: 'speakerphone', cancel: 'circle-x',
  chat_bubble_outline: 'message-circle', check: 'check', check_circle: 'circle-check', chevron_left: 'chevron-left', chevron_right: 'chevron-right', clear_all: 'clear-all', close: 'x', cloud_off: 'cloud-off', cloud_upload: 'cloud-upload',
  compare_arrows: 'arrows-left-right', confirmation_number: 'ticket', content_copy: 'copy', content_paste: 'clipboard', dashboard: 'layout-dashboard', delete: 'trash', delete_sweep: 'trash-x', description: 'file-text', difference: 'file-diff',
  edit: 'pencil', error: 'alert-circle', error_outline: 'alert-circle', event_note: 'calendar-event', expand_less: 'chevron-up', expand_more: 'chevron-down', fact_check: 'list-check', forum: 'messages', front_hand: 'hand-stop', groups: 'users-group',
  side_panel: 'layout-sidebar-right', contrast: 'contrast', light_mode: 'sun', dark_mode: 'moon', undo: 'arrow-back-up', person: 'user',
  help_outline: 'help-circle', help: 'help-circle', checklist: 'checklist', lock: 'lock', shield: 'shield', school: 'school', poll: 'chart-bar', flag: 'flag', history: 'history', history_edu: 'writing', home: 'home', hourglass_bottom: 'hourglass', hourglass_empty: 'hourglass', image: 'photo', inbox: 'inbox', info: 'info-circle',
  keyboard_arrow_down: 'chevron-down', keyboard_arrow_left: 'chevron-left', keyboard_arrow_right: 'chevron-right', keyboard_arrow_up: 'chevron-up', lightbulb: 'bulb', link_off: 'link-off', lock_clock: 'lock', lock_outline: 'lock', mail: 'mail',
  menu: 'menu-2', merge: 'git-merge', merge_type: 'git-merge', mic: 'microphone', mic_none: 'microphone', more_horiz: 'dots', more_vert: 'dots-vertical', notifications_active: 'bell-ringing', open_in_new: 'external-link', pause_circle: 'player-pause',
  play_arrow: 'player-play', play_circle: 'player-play', power: 'plug-connected', power_off: 'plug-connected-x', priority_high: 'alert-circle', psychology: 'brain', public: 'world', published_with_changes: 'refresh-dot', radio_button_unchecked: 'circle',
  rate_review: 'message-2-check', receipt_long: 'receipt', record_voice_over: 'speakerphone', refresh: 'refresh', remove_circle_outline: 'circle-minus', replay: 'rotate', rocket_launch: 'rocket', schedule: 'clock', search: 'search', send: 'send-2',
  settings_suggest: 'automation', smart_toy: 'robot', stop: 'player-stop', straighten: 'ruler-2', sync: 'refresh', task_alt: 'circle-check', thumb_up: 'thumb-up', traffic: 'traffic-lights', tune: 'adjustments-horizontal',
  unfold_less: 'fold', unfold_more: 'arrows-move-vertical', verified: 'rosette-discount-check', verified_user: 'shield-check', videocam: 'video', visibility: 'eye', warning: 'alert-triangle', warning_amber: 'alert-triangle'
}
const dir = process.argv[2]
const STYLE = 'fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round'
// ours: a square in a circle; the plain square reads as an empty checkbox
const out = { stop_circle: ['M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0', 'M9 9h6v6h-6z'] }
for (const [name, tabler] of Object.entries(MAP)) {
  const file = path.join(dir, `${tabler}.svg`)
  if (!fs.existsSync(file)) { console.error(`no ${tabler} for ${name}`); process.exitCode = 1; continue }
  const svg = fs.readFileSync(file, 'utf8')
  if (/<(circle|rect|line|poly)/.test(svg)) console.error(`${tabler} is not only paths`)
  out[name] = [...svg.matchAll(/<path d="([^"]+)"/g)].map(m => m[1])
}
fs.writeFileSync(new URL('../web/src/icons.js', import.meta.url), `// Made by scripts/icons.mjs from Tabler Icons (MIT License, Copyright (c) 2020-2026 Paweł Kuna). Do not edit by hand.
const STYLE = '${STYLE}'
const PATHS = {
${Object.entries(out).map(([k, v]) => `  ${k}: ${JSON.stringify(v).replaceAll('"', "'")}`).join(',\n')}
}
export const icons = Object.fromEntries(Object.entries(PATHS).map(([k, v]) => [k, v.map(d => \`\${d}@@\${STYLE}\`).join('&&') + '|0 0 24 24']))
`)
console.log(Object.keys(out).length, 'icons')
