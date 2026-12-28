// The office in 3D (three.js): the room, the desks, the people and the manager who walks around. It knows nothing of
// the app: OfficePage.vue gives it the crew (crew.js) with sync() and hears about clicks.
import * as THREE from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { STATE, STEPS, makeGrid } from './crew.js'
import { createFight } from './fight.js'

const ROOM = { x0: -11, x1: 11, z0: -8, z1: 8 }
const DOOR = { x: -10.2, z: 6.7 }
const ENTRY = { x: 3.3, z: 3 }
const seat = (x, z) => ({ x, z })
// a desk stands at z, its owner sits behind it at z + 0.78 and looks at the back wall: from the front you see the screens
const PLAN = {
  builders: [seat(-8.6, -3.8), seat(-5.8, -3.8), seat(-3, -3.8), seat(-0.2, -3.8), seat(-8.6, 0), seat(-5.8, 0), seat(-3, 0), seat(-0.2, 0)],
  answers: [seat(-8.6, 3.9), seat(-5.8, 3.9)],
  alerts: [seat(-3, 3.9), seat(-0.2, 3.9)],
  helpers: [seat(5.4, 0), seat(7.5, 0), seat(9.6, 0), seat(5.4, 3.9), seat(7.5, 3.9), seat(9.6, 3.9)],
  planner: [seat(8.4, -6)]
}
const SIT = 0.78
const GLASS = { x: 5.4, z: -3.2, gap: [5.4, 6.9] } // the planner's room: its two glass walls and the way in
const AREAS = [
  { text: 'Builders', x: -4.4, z: 1.95 }, { text: 'Answers', x: -7.2, z: 5.75 }, { text: 'Alerts', x: -1.6, z: 5.75 },
  { text: 'Specialists', x: 7.5, z: 1.95 }, { text: 'Planner', x: 8.4, z: -4.1 }
]
const RING = { x: 2.7, z: 0.6 } // the boxing ring, in the aisle
const GYM = [{ x: 2.6, z: 3.4 }, { x: 2.6, z: 5 }, { x: 2.6, z: -2.6 }]
const CORNER = [{ x: 3.4, z: -7.2 }, { x: 3.4, z: -6.2 }, { x: 3.4, z: -5.2 }]
const PUSHUPS = 10
const CORNER_SECONDS = 20
const DAY = { sky: '#dfe9f1', wall: '#f3f1ec', floor: '#d9c3a0', seam: '#c9b08a', hemi: 2.3, ground: '#d8cbb4', sun: 2.6, sunColor: '#fff2dc', glow: 0, out: ['#9fc6e8', '#e9f3fa'], text: 'rgba(60,45,25,.5)' }
const NIGHT = { sky: '#15181d', wall: '#5a5f68', floor: '#7d6a50', seam: '#66553d', hemi: 0.55, ground: '#3a3328', sun: 0.5, sunColor: '#a9c1ff', glow: 1, out: ['#0c1730', '#2a3f66'], text: 'rgba(255,240,215,.42)' }
const SHIRTS = ['#3d6fb4', '#c26a3d', '#4d8a6a', '#8a5a9c', '#b8485a', '#38808a', '#a08430', '#5b6578']
const SKINS = ['#f1c9a5', '#d9a47a', '#a8734b', '#7a4e32', '#e8b48f']
const HAIRS = ['#2b211c', '#4a3324', '#171515', '#8a5a34', '#6b6660']
// mixed well, since ids of one kind differ only in their last letters
const hash = s => { let n = 2166136261; for (const c of String(s)) n = Math.imul(n ^ c.charCodeAt(0), 16777619); n = Math.imul(n ^ (n >>> 15), 2246822507); n = Math.imul(n ^ (n >>> 13), 3266489909); return (n ^ (n >>> 16)) >>> 0 }
const V = (x, y, z) => new THREE.Vector3(x, y, z)
const ease = (a, b, rate, dt) => a + (b - a) * (1 - Math.exp(-rate * dt))
const turn = (a, b, rate, dt) => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * (1 - Math.exp(-rate * dt))

export function createOffice (canvas, { dark = false, calm = false, onSelect, onBoard, onWalk, onAct, onFight, place }) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'low-power' })
  renderer.setPixelRatio(Math.min(devicePixelRatio, matchMedia('(pointer: coarse)').matches ? 1.5 : 2))
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFShadowMap
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 90)

  // ---------- shared shapes and colours ----------
  const mats = new Map()
  const mat = (color, o = {}) => {
    const k = color + JSON.stringify(o)
    if (!mats.has(k)) mats.set(k, new THREE.MeshStandardMaterial({ color, roughness: 0.75, ...o }))
    return mats.get(k)
  }
  const box = new THREE.BoxGeometry(1, 1, 1)
  const cyl = new THREE.CylinderGeometry(1, 1, 1, 20)
  const ball = new THREE.SphereGeometry(1, 20, 14)
  const limb = new THREE.CapsuleGeometry(0.052, 0.3, 4, 10)
  limb.translate(0, -0.19, 0)
  const chest = new THREE.CapsuleGeometry(0.17, 0.26, 6, 16)
  const cap = new THREE.SphereGeometry(0.142, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.56)
  const add = (to, geo, m, [x, y, z], [sx, sy, sz] = [1, 1, 1], shadow = true) => {
    const o = new THREE.Mesh(geo, m)
    o.position.set(x, y, z)
    o.scale.set(sx, sy, sz)
    o.castShadow = shadow
    o.receiveShadow = true
    to.add(o)
    return o
  }
  const paint = (w, h, draw) => {
    const c = document.createElement('canvas')
    c.width = w; c.height = h
    const t = new THREE.CanvasTexture(c)
    t.colorSpace = THREE.SRGBColorSpace
    t.anisotropy = 8
    t.redraw = fn => { fn(c.getContext('2d'), w, h); t.needsUpdate = true }
    if (draw) t.redraw(draw)
    return t
  }
  const FONT = '"Segoe UI", system-ui, sans-serif'

  // ---------- the room ----------
  const hemi = new THREE.HemisphereLight('#ffffff', DAY.ground, 1.4)
  const sun = new THREE.DirectionalLight('#fff', 2.4)
  sun.position.set(-9, 15, 9)
  sun.castShadow = true
  sun.shadow.mapSize.set(2048, 2048)
  Object.assign(sun.shadow.camera, { left: -15, right: 15, top: 13, bottom: -13, near: 1, far: 40 })
  sun.shadow.bias = -0.0004
  sun.shadow.autoUpdate = false // redrawn every second frame, which nobody sees and halves the work
  sun.shadow.normalBias = 0.03
  scene.add(hemi, sun, sun.target)

  const W = ROOM.x1 - ROOM.x0
  const D = ROOM.z1 - ROOM.z0
  const floorTex = paint(1408, 1024)
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(W, D), new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.7 }))
  floor.rotation.x = -Math.PI / 2
  floor.receiveShadow = true
  floor.userData.live = true
  scene.add(floor)
  add(scene, box, mat('#8d8071'), [0, -0.16, 0], [W + 0.3, 0.3, D + 0.3], false)

  const wallMat = new THREE.MeshStandardMaterial({ roughness: 0.95 })
  const outTex = paint(16, 256)
  const outMat = new THREE.MeshBasicMaterial({ map: outTex })
  // walls hide when the camera is behind them, so the office can be seen from every side
  const walls = []
  const wall = (len, [x, z], rot, windows) => {
    const g = new THREE.Group()
    g.position.set(x, 0, z)
    g.rotation.y = rot
    const H = 3.4
    let from = -len / 2
    const part = (a, b, y0, y1) => b > a && add(g, box, wallMat, [(a + b) / 2, (y0 + y1) / 2, 0], [b - a, y1 - y0, 0.16], false)
    for (const [c, w] of windows) {
      part(from, c - w / 2, 0, H)
      part(c - w / 2, c + w / 2, 0, 0.9)
      part(c - w / 2, c + w / 2, 2.8, H)
      const sky = new THREE.Mesh(new THREE.PlaneGeometry(w, 1.9), outMat)
      sky.position.set(c, 1.85, -0.05)
      g.add(sky)
      const frame = mat('#ffffff')
      for (const k of [-0.5, 0, 0.5]) add(g, box, frame, [c + k * w, 1.85, 0.03], [0.05, 1.95, 0.08], false)
      for (const y of [0.9, 2.8]) add(g, box, frame, [c, y, 0.05], [w + 0.1, 0.06, 0.16], false)
      from = c + w / 2
    }
    part(from, len / 2, 0, H)
    add(g, box, mat('#e4dfd5'), [0, 0.06, 0.1], [len, 0.12, 0.03], false)
    g.userData.live = true
    scene.add(g)
    walls.push({ g, n: V(Math.sin(rot), 0, Math.cos(rot)), at: V(x, 0, z) })
    return g
  }
  const backWall = wall(W, [0, ROOM.z0], 0, [[-9.4, 1.8], [3.6, 1.8], [8.4, 3.4]])
  wall(D, [ROOM.x0, 0], Math.PI / 2, [[-3.2, 3], [1, 3], [5, 2.4]].map(([c, w]) => [-c, w]).sort((a, b) => a[0] - b[0]))
  wall(D, [ROOM.x1, 0], -Math.PI / 2, [[-1, 3], [3.4, 3]])

  // the flow board on the back wall
  const boardTex = paint(2048, 620)
  const board = new THREE.Mesh(new THREE.PlaneGeometry(9, 2.72), new THREE.MeshStandardMaterial({ map: boardTex, roughness: 0.5, emissive: '#ffffff', emissiveMap: boardTex, emissiveIntensity: 0.15 }))
  board.position.set(-3.5, 1.86, 0.13)
  backWall.add(board)
  add(backWall, box, mat('#c9ccd1', { metalness: 0.3, roughness: 0.4 }), [-3.5, 1.86, 0.1], [9.12, 2.84, 0.04], false)

  const blocks = []
  const block = (x0, x1, z0, z1) => blocks.push({ x0, x1, z0, z1 })

  // the planner's glass room
  const glass = new THREE.MeshStandardMaterial({ color: '#bcdcec', transparent: true, opacity: 0.2, roughness: 0.08, metalness: 0.1, depthWrite: false })
  const rail = mat('#3b4048', { metalness: 0.4, roughness: 0.4 })
  add(scene, box, glass, [GLASS.x, 1.25, (ROOM.z0 + GLASS.z) / 2], [0.05, 2.5, GLASS.z - ROOM.z0], false)
  add(scene, box, glass, [(GLASS.gap[1] + ROOM.x1) / 2, 1.25, GLASS.z], [ROOM.x1 - GLASS.gap[1], 2.5, 0.05], false)
  add(scene, box, rail, [GLASS.x, 2.5, (ROOM.z0 + GLASS.z) / 2], [0.07, 0.07, GLASS.z - ROOM.z0], false)
  add(scene, box, rail, [(GLASS.x + ROOM.x1) / 2, 2.5, GLASS.z], [ROOM.x1 - GLASS.x, 0.07, 0.07], false)
  for (const x of [GLASS.x, GLASS.gap[1]]) add(scene, box, rail, [x, 1.25, GLASS.z], [0.07, 2.5, 0.07])
  block(GLASS.x - 0.04, GLASS.x + 0.04, ROOM.z0, GLASS.z)
  block(GLASS.gap[1], ROOM.x1, GLASS.z - 0.04, GLASS.z + 0.04)

  const rug = (x, z, w, d, c) => { add(scene, box, mat(c, { roughness: 1 }), [x, 0.012, z], [w, 0.024, d], false) }
  rug(8.3, -5.6, 4, 3.4, '#8fa3a0')

  const plant = (x, z, s = 1) => {
    const g = new THREE.Group()
    add(g, new THREE.CylinderGeometry(0.2, 0.15, 0.36, 18), mat('#e9e6e0'), [0, 0.18, 0])
    const leaf = mat('#4c7d4f', { roughness: 0.85 })
    const leaf2 = mat('#649a5e', { roughness: 0.85 })
    for (let i = 0; i < 9; i++) {
      const a = i * 2.4
      const l = add(g, ball, i % 2 ? leaf : leaf2, [Math.cos(a) * 0.19, 0.62 + (i % 4) * 0.13, Math.sin(a) * 0.19], [0.09, 0.27, 0.035])
      l.rotation.set(Math.sin(a) * 0.55, -a, -Math.cos(a) * 0.55)
    }
    g.position.set(x, 0, z)
    g.scale.setScalar(s)
    scene.add(g)
    block(x - 0.2, x + 0.2, z - 0.2, z + 0.2)
  }
  plant(-10.4, -7.3, 1.4); plant(4.6, -7.3, 1.3); plant(10.4, -7.3, 1.2); plant(2.2, -7.4, 1); plant(10.4, 6.9, 1.4); plant(-10.4, 2.6, 1.1)

  // a sofa and a coffee table by the window, and the coffee counter
  const sofa = mat('#6f8391', { roughness: 0.95 })
  add(scene, box, sofa, [2.1, 0.25, 6.95], [2.2, 0.36, 0.85]); add(scene, box, sofa, [2.1, 0.55, 7.32], [2.2, 0.6, 0.2])
  for (const x of [0.92, 3.28]) add(scene, box, sofa, [x, 0.36, 6.95], [0.2, 0.55, 0.85])
  block(0.8, 3.4, 6.5, 7.5)
  add(scene, box, mat('#ece8e1'), [7.6, 0.47, 7.25], [3, 0.94, 0.6]); add(scene, box, mat('#b98d5b'), [7.6, 0.96, 7.25], [3.1, 0.05, 0.68])
  add(scene, box, mat('#2f3338', { roughness: 0.35 }), [6.8, 1.2, 7.25], [0.42, 0.44, 0.4])
  for (const x of [7.6, 7.85, 8.1]) add(scene, cyl, mat('#ffffff'), [x, 1.04, 7.2], [0.045, 0.1, 0.045])
  block(6, 9.2, 6.85, 7.6)

  // ---------- desks ----------
  const wood = mat('#c99b66', { roughness: 0.6 })
  const topMat = mat('#f4f2ee', { roughness: 0.5 })
  const dkGrey = mat('#33373d', { roughness: 0.6 })
  const alu = mat('#b9bdc3', { metalness: 0.5, roughness: 0.35 })
  const lampMat = new THREE.MeshStandardMaterial({ color: '#fff6e0', emissive: '#ffd79a', emissiveIntensity: 0 })
  const seats = new Map()
  const hits = []
  const screenGeo = new THREE.PlaneGeometry(0.6, 0.38)
  const ringGeo = new THREE.RingGeometry(0.42, 0.5, 40)
  for (const [zone, list] of Object.entries(PLAN)) {
    list.forEach(({ x, z }, i) => {
      const g = new THREE.Group()
      g.position.set(x, 0, z)
      const w = zone === 'planner' ? 2.2 : zone === 'helpers' ? 1.5 : 1.8
      add(g, box, zone === 'planner' ? wood : topMat, [0, 0.74, 0], [w, 0.05, 0.8])
      for (const k of [-1, 1]) for (const q of [-1, 1]) add(g, box, wood, [k * (w / 2 - 0.08), 0.36, q * 0.33], [0.05, 0.72, 0.05])
      // chair
      const chair = new THREE.Group()
      add(chair, box, dkGrey, [0, 0.46, 0], [0.48, 0.07, 0.46]); add(chair, box, dkGrey, [0, 0.83, 0.25], [0.44, 0.56, 0.06])
      add(chair, cyl, alu, [0, 0.25, 0], [0.03, 0.4, 0.03]); add(chair, cyl, dkGrey, [0, 0.05, 0], [0.25, 0.04, 0.25])
      chair.position.z = SIT
      g.add(chair)
      // laptop: closed lid down until somebody sits there
      add(g, box, alu, [0, 0.78, 0.12], [0.64, 0.022, 0.4])
      add(g, box, dkGrey, [0, 0.793, 0.1], [0.56, 0.004, 0.2], false)
      const lid = new THREE.Group()
      lid.position.set(0, 0.79, -0.08)
      lid.userData.live = true
      add(lid, box, alu, [0, 0.21, -0.008], [0.64, 0.42, 0.014])
      const tex = paint(600, 380)
      const scr = new THREE.Mesh(screenGeo, new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }))
      scr.position.set(0, 0.21, 0.004)
      lid.add(scr)
      g.add(lid)
      // a lamp, a mug or a small plant, so no two desks look the same
      if (i % 2 === 0) { add(g, cyl, dkGrey, [w / 2 - 0.2, 0.775, -0.2], [0.08, 0.02, 0.08]); add(g, cyl, dkGrey, [w / 2 - 0.2, 0.98, -0.2], [0.012, 0.42, 0.012]); add(g, ball, lampMat, [w / 2 - 0.2, 1.2, -0.2], [0.085, 0.07, 0.085], false) }
      if (i % 3 !== 1) add(g, cyl, mat(SHIRTS[(i * 3 + zone.length) % 8]), [-w / 2 + 0.25, 0.815, 0.12], [0.04, 0.1, 0.04])
      if (i % 3 === 1) for (let k = 0; k < 3; k++) add(g, box, mat(['#d8d3c8', '#5f7f9c', '#c9785a'][k]), [-w / 2 + 0.3, 0.78 + k * 0.03, -0.15], [0.3 - k * 0.03, 0.028, 0.22])
      const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, toneMapped: false }))
      ring.rotation.x = -Math.PI / 2
      ring.position.set(0, 0.03, SIT)
      ring.visible = false
      ring.userData.live = true
      g.add(ring)
      const hit = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ visible: false }))
      hit.position.set(0, 0.8, 0.35)
      hit.scale.set(w, 1.6, 1.5)
      hit.userData.live = true
      g.add(hit)
      hits.push(hit)
      scene.add(g)
      block(x - w / 2, x + w / 2, z - 0.4, z + 0.4)
      block(x - 0.26, x + 0.26, z + 0.4, z + SIT + 0.26)
      seats.set(`${zone}:${i}`, { x, z: z + SIT, desk: z, w, lid, tex, ring, hit, id: '' })
    })
  }
  const lamps = [[-4.4, -1.6], [-4.4, 4], [7.5, 2], [8.2, -5.4]].map(([x, z]) => { const l = new THREE.PointLight('#ffcf94', 0, 13, 1.6); l.position.set(x, 2.9, z); scene.add(l); return l })
  const grid = makeGrid(ROOM, blocks)
  // furniture that never moves becomes one mesh per colour: hundreds of draw calls less on a laptop's graphics chip
  {
    scene.updateMatrixWorld(true)
    const by = new Map()
    const look = o => {
      if (o.userData.live) return
      if (o.isMesh) { const k = o.material.uuid + o.castShadow; if (!by.has(k)) by.set(k, []); by.get(k).push(o) }
      o.children.forEach(look)
    }
    scene.children.forEach(look)
    for (const list of by.values()) {
      const m = new THREE.Mesh(mergeGeometries(list.map(o => o.geometry.clone().applyMatrix4(o.matrixWorld))), list[0].material)
      m.castShadow = list[0].castShadow
      m.receiveShadow = true
      for (const o of list) o.removeFromParent()
      scene.add(m)
    }
  }

  // ---------- people ----------
  function makePerson (key, { shirt, tie } = {}) {
    const h = hash(key)
    const skin = mat(SKINS[h % 5], { roughness: 0.8 })
    const top = mat(shirt || SHIRTS[(h >>> 4) % 8], { roughness: 0.9 })
    const hair = mat(HAIRS[(h >>> 8) % 5], { roughness: 0.95 })
    const trousers = mat(tie ? '#23272e' : ['#2f3743', '#4a4238', '#3a4a5e'][(h >>> 12) % 3], { roughness: 0.9 })
    const root = new THREE.Group()
    const body = new THREE.Group()
    root.add(body)
    const spine = new THREE.Group()
    body.add(spine)
    add(spine, chest, top, [0, 0.29, 0], [1.05, 1, 0.8])
    add(spine, cyl, skin, [0, 0.58, 0], [0.05, 0.1, 0.05])
    const head = new THREE.Group()
    head.position.y = 0.74
    spine.add(head)
    add(head, ball, skin, [0, 0, 0], [0.128, 0.145, 0.132])
    const hr = add(head, cap, hair, [0, 0.016, 0.012])
    hr.rotation.x = 0.32
    if ((h >>> 16) % 3 === 0) add(head, ball, hair, [0, 0.05, 0.13], [0.07, 0.07, 0.06])
    if ((h >>> 16) % 3 === 1) add(head, ball, hair, [0, -0.06, 0.05], [0.14, 0.17, 0.1])
    for (const k of [-1, 1]) add(head, ball, mat('#1c1a19'), [k * 0.045, 0.005, -0.124], [0.013, 0.016, 0.01], false)
    if (tie) { add(spine, box, mat('#f5f5f5'), [0, 0.42, -0.13], [0.1, 0.16, 0.03]); add(spine, box, mat('#b3261e'), [0, 0.36, -0.15], [0.035, 0.24, 0.02]) }
    const joint = (parent, x, y, m, end, foot) => {
      const a = new THREE.Group(); a.position.set(x, y, 0); parent.add(a)
      add(a, limb, m, [0, 0, 0])
      const b = new THREE.Group(); b.position.y = -0.37; a.add(b)
      add(b, limb, foot ? m : end, [0, 0, 0], foot ? [1, 1, 1] : [0.85, 0.8, 0.85])
      if (foot) add(b, box, mat('#26282c'), [0, -0.42, -0.05], [0.1, 0.07, 0.23]); else add(b, ball, end, [0, -0.33, 0], [0.05, 0.06, 0.045])
      return [a, b]
    }
    const arms = [-1, 1].map(k => joint(spine, k * 0.215, 0.47, top, skin))
    const legs = [-1, 1].map(k => joint(body, k * 0.09, 0, trousers, trousers, true))
    for (const [a, b] of arms) { a.scale.setScalar(0.82); b.scale.setScalar(1) }
    scene.add(root)
    return { root, body, spine, head, arms, legs, act: null, phase: (h % 628) / 100, pose: { hip: 0.86, thigh: 0, shin: 0, lean: 0, nod: 0, look: 0, tip: 0, a: [0, 0], b: [0, 0] } }
  }
  // standing poses of the punishments and the ring (tip: the whole body leans forward (-) or back (+), about the hips)
  const UP = {
    guardUp: q => ({ hip: 0.83 + Math.abs(Math.sin(q * 5)) * 0.03, step: 0.22, lean: 0.12, a: [0.95, 0.8], b: [1.75, 1.9] }),
    jab0: () => ({ hip: 0.8, step: 0.3, lean: 0.26, a: [1.62, 0.8], b: [0.05, 1.9] }),
    jab1: () => ({ hip: 0.8, step: -0.3, lean: 0.26, a: [0.95, 1.62], b: [1.75, 0.05] }),
    windup: q => ({ hip: 0.78, step: 0.3, lean: -0.16, a: [0.9, -0.75 + Math.sin(q * 30) * 0.05], b: [1.7, 1.9] }),
    cover: () => ({ hip: 0.78, step: 0.2, lean: 0.2, nod: 0.35, a: [1.5, 1.5], b: [2.05, 2.05] }),
    flinch: () => ({ hip: 0.82, lean: -0.34, nod: -0.4, a: [0.5, 0.5], b: [1.2, 1.2] }),
    dizzy: q => ({ hip: 0.8, lean: Math.sin(q * 4) * 0.16, look: Math.sin(q * 5) * 0.5, a: [0.15, 0.15], b: [0.3, 0.3] }),
    knockedOut: () => ({ hip: 0.17, tip: 1.52, a: [0.2, 0.2], b: [0.1, 0.1], out: [0.9, 0.9] }),
    cheer: q => ({ hip: 0.86 + Math.abs(Math.sin(q * 7)) * 0.14, nod: -0.15, a: [2.9, 2.9], b: [0.2, 0.2], out: [0.25, 0.25] }),
    corner: q => ({ nod: 0.5, lean: 0.08, a: [0, 0], b: [0.1, 0.1], look: Math.sin(q * 0.8) > 0.93 ? 0.9 : 0 }),
    sorry: () => ({ lean: 0.5, nod: 0.4, a: [0.1, 0.1], b: [0.1, 0.1] }),
    pushup: (q, p) => { const d = (1 - Math.cos((p.act?.n || 0) * Math.PI * 2)) / 2; return { hip: 0.4 - d * 0.17, tip: -1.3 - d * 0.1, nod: -0.25, a: [1.42 - d * 0.75, 1.42 - d * 0.75], b: [0.05 + d * 1.35, 0.05 + d * 1.35], out: [0.12 + d * 0.3, 0.12 + d * 0.3] } },
    arms: () => ({ a: [0.75, 0.75], b: [1.9, 1.9], lean: -0.04 }),
    throwBack: () => ({ lean: -0.12, a: [0.3, 3.5], b: [0.3, 0.7] }),
    throwOut: () => ({ lean: 0.2, a: [0.2, 1.3], b: [0.3, 0.1] })
  }
  // the pose each state is held in; everything eases towards it
  function pose (p, kind, t, dt) {
    const s = Math.sin
    const q = t + p.phase
    const want = { hip: 0.53, thigh: 1.5, shin: -1.5, lean: 0.06, nod: 0.1, look: 0, tip: 0, a: [0.55, 0.55], b: [1.05, 1.05], out: [0, 0] }
    if (kind === 'walk' || kind === 'stand') {
      const w = kind === 'walk' ? s(t * 9) : 0
      Object.assign(want, { hip: 0.86 + (kind === 'walk' ? Math.abs(Math.cos(t * 9)) * 0.03 : 0), thigh: 0, shin: 0, lean: kind === 'walk' ? 0.05 : 0, nod: 0, a: [w * 0.5, -w * 0.5], b: [0.25, 0.25] })
      want.step = w * 0.62
    } else if (UP[kind]) Object.assign(want, { hip: 0.86, thigh: 0, shin: 0, lean: 0, nod: 0, step: 0 }, UP[kind](q, p))
    else if (kind === 'bonk') Object.assign(want, { a: [2.3, 2.3], b: [1.5, 1.5], lean: 0.3, nod: 0.5 })
    else if (kind === 'working') {
      const burst = s(q * 0.7) > -0.55 // types, then stops to read
      Object.assign(want, { a: burst ? [0.62 + s(q * 13) * 0.05, 0.62 + s(q * 11 + 1) * 0.05] : [0.6, 0.95], b: burst ? [0.98 + s(q * 15) * 0.07, 0.98 + s(q * 14 + 2) * 0.07] : [1, 1.75], nod: burst ? 0.16 : 0.05, look: s(q * 0.45) * 0.16, lean: 0.12 })
    } else if (kind === 'asking') Object.assign(want, { a: [0.5, 2.9], b: [0.9, 0.12], out: [0, 0.1 + s(q * 4) * 0.16], lean: 0, nod: -0.05, look: s(q * 0.6) * 0.5 })
    else if (kind === 'stuck') Object.assign(want, { a: [1.0, 1.0], b: [1.25, 1.25], lean: 0.42, nod: 0.5 })
    else if (kind === 'ready') Object.assign(want, { a: [0.25, 0.25], b: [0.95, 0.95], lean: -0.16, nod: -0.06, look: s(q * 0.4) * 0.4 })
    else Object.assign(want, { a: [0.3, 0.3], b: [1, 1], lean: -0.05, nod: 0.02 + s(q * 0.5) * 0.03, look: s(q * 0.23) * 0.45 })
    const o = p.pose
    const fast = kind === 'walk' ? 18 : /^(jab|throw|flinch)/.test(kind) ? 26 : 9
    for (const k of ['hip', 'thigh', 'shin', 'lean', 'nod', 'look', 'tip']) o[k] = ease(o[k], want[k], fast, dt)
    o.step = ease(o.step || 0, want.step || 0, 20, dt)
    p.body.position.y = o.hip
    p.body.rotation.x = o.tip
    p.spine.rotation.x = -o.lean
    p.spine.scale.y = 1 + s(q * 1.7) * 0.006
    p.head.rotation.set(-o.nod, o.look, 0)
    for (const k of [0, 1]) {
      o.a[k] = ease(o.a[k], want.a[k], fast > 20 ? 30 : 14, dt)
      o.b[k] = ease(o.b[k], want.b[k], fast > 20 ? 30 : 14, dt)
      p.arms[k][0].rotation.set(o.a[k], 0, (want.out?.[k] || 0) * (k ? 1 : -1) + (k ? 0.06 : -0.06))
      p.arms[k][1].rotation.x = o.b[k]
      const step = (k ? -1 : 1) * o.step
      p.legs[k][0].rotation.x = o.thigh + step
      p.legs[k][1].rotation.x = o.shin - Math.max(0, -step) * 1.1
    }
  }
  // along a way at walking speed; true while under way
  function follow (p, dt, speed) {
    if (!p.way?.length) return false
    let left = speed * dt
    const at = p.root.position
    while (left > 0 && p.way.length) {
      const n = p.way[0]
      const d = Math.hypot(n.x - at.x, n.z - at.z)
      if (d > 1e-3) p.root.rotation.y = turn(p.root.rotation.y, Math.atan2(at.x - n.x, at.z - n.z), 11, dt)
      if (d <= left) { at.x = n.x; at.z = n.z; left -= d; p.way.shift() } else { at.x += (n.x - at.x) * left / d; at.z += (n.z - at.z) * left / d; left = 0 }
    }
    return true
  }

  const people = new Map()
  const leaving = new Set()
  let first = true
  const opened = performance.now()
  let crew = []
  function sync (list, seatOf, board) {
    crew = list
    const here = new Set(list.map(c => c.id))
    for (const [id, p] of people) {
      if (here.has(id)) continue
      stopAct(p)
      people.delete(id)
      leaving.add(p)
      freeSeat(p)
      p.way = grid.path(p.root.position, DOOR)
    }
    for (const c of list) {
      const s = seats.get(seatOf.get(c.id))
      if (!s) continue
      let p = people.get(c.id)
      if (!p) {
        p = makePerson(c.id)
        p.seat = s
        people.set(c.id, p)
        if (first || calm || performance.now() - opened < 6000) {
          // here already when you came in
          p.root.position.set(s.x, 0, s.z); p.sits = true } else {
          p.root.position.set(DOOR.x, 0, DOOR.z)
          p.way = grid.path(DOOR, { x: s.x, z: s.z + 0.8 })
        }
      }
      s.id = c.id
      p.data = c
      drawScreen(s, c)
      s.ring.material.color.set(STATE[c.state].color)
    }
    drawBoard(board)
    drawLinks()
    first = false
  }
  function freeSeat (p) { if (p.seat && p.seat.id === p.data?.id) { p.seat.id = ''; p.seat.ring.visible = false } }

  // ---------- what is on the laptops and on the board ----------
  const clip = (g, s, w) => { s = String(s || ''); if (g.measureText(s).width <= w) return s; while (s && g.measureText(`${s}…`).width > w) s = s.slice(0, -1); return `${s}…` }
  function drawScreen (s, c) {
    const key = JSON.stringify([c.state, c.doing, c.recent, c.key, c.title])
    if (s.drawn === key) return
    s.drawn = key
    s.tex.redraw((g, w, h) => {
      const on = c.state === 'working' || c.state === 'asking'
      g.fillStyle = on ? '#10151c' : '#1b2430'
      g.fillRect(0, 0, w, h)
      g.fillStyle = STATE[c.state].color
      g.fillRect(0, 0, w, 10)
      g.textBaseline = 'middle'
      if (!on) {
        g.textAlign = 'center'
        g.fillStyle = '#fff'
        g.font = `600 44px ${FONT}`
        g.fillText(clip(g, STATE[c.state].label, w - 40), w / 2, h / 2 - 22)
        g.fillStyle = '#9fb0c4'
        g.font = `28px ${FONT}`
        g.fillText(clip(g, c.key || c.title, w - 60), w / 2, h / 2 + 34)
        g.textAlign = 'left'
        return
      }
      g.fillStyle = '#e8eef6'
      g.font = `600 30px ${FONT}`
      g.fillText(clip(g, c.key ? `${c.key}  ${c.title}` : c.title || c.role, w - 48), 24, 44)
      g.font = '25px Consolas, ui-monospace, monospace'
      const rows = c.recent.slice(-5)
      rows.forEach((r, i) => {
        const y = 96 + i * 42
        g.fillStyle = r.bad ? '#ff8d85' : r.done ? '#7fd6a2' : '#ffd479'
        g.fillRect(24, y - 7, 14, 14)
        g.fillStyle = r.done ? '#93a4b8' : '#e8eef6'
        g.fillText(clip(g, r.text, w - 80), 52, y)
      })
      g.fillStyle = c.state === 'asking' ? '#e08a00' : '#1c2a3a'
      g.fillRect(0, h - 58, w, 58)
      g.fillStyle = '#fff'
      g.font = `600 27px ${FONT}`
      g.fillText(clip(g, c.doing, w - 48), 24, h - 28)
    })
  }
  let boardKey = ''
  function drawBoard (cards) {
    const key = JSON.stringify(cards)
    if (key === boardKey) return
    boardKey = key
    boardTex.redraw((g, w, h) => {
      g.fillStyle = '#fbfcfd'
      g.fillRect(0, 0, w, h)
      const cw = (w - 40) / STEPS.length
      g.textBaseline = 'middle'
      STEPS.forEach((name, i) => {
        const x = 20 + i * cw
        const mine = cards.filter(c => c.step === i)
        g.fillStyle = i % 2 ? '#f1f4f7' : '#e9eef3'
        g.fillRect(x + 5, 20, cw - 10, h - 40)
        g.fillStyle = '#26323f'
        g.font = `600 34px ${FONT}`
        g.fillText(name, x + 22, 58)
        mine.slice(0, 5).forEach((c, k) => {
          const y = 98 + k * 98
          g.fillStyle = '#fff'
          g.shadowColor = 'rgba(20,30,45,.18)'; g.shadowBlur = 8; g.shadowOffsetY = 3
          g.fillRect(x + 16, y, cw - 32, 86)
          g.shadowColor = 'transparent'
          g.fillStyle = STATE[c.state].color
          g.fillRect(x + 16, y, 9, 86)
          g.fillStyle = '#17212c'
          g.font = `600 31px ${FONT}`
          g.fillText(clip(g, c.key || 'Task', cw - 64), x + 38, y + 28)
          g.fillStyle = '#5a6877'
          g.font = `23px ${FONT}`
          g.fillText(clip(g, c.title, cw - 64), x + 38, y + 61)
        })
        if (mine.length > 5) { g.fillStyle = '#5a6877'; g.font = `600 26px ${FONT}`; g.fillText(`+${mine.length - 5}`, x + cw - 66, 58) }
      })
    })
  }
  function drawFloor (c) {
    floorTex.redraw((g, w, h) => {
      g.fillStyle = c.floor
      g.fillRect(0, 0, w, h)
      const row = 22
      for (let y = 0, r = 0; y < h; y += row, r++) {
        for (let x = -((r * 137) % 260); x < w; x += 260) {
          g.fillStyle = `rgba(${(r * 7 + x) % 3 ? '255,255,255' : '70,45,15'},${0.02 + ((r * 31 + x * 7) % 5 + 5) % 5 * 0.013})`
          g.fillRect(x, y, 260, row)
          g.fillStyle = c.seam
          g.fillRect(x, y, 1.5, row)
        }
        g.fillStyle = c.seam
        g.fillRect(0, y, w, 1)
      }
      g.fillStyle = c.text
      g.font = `600 27px ${FONT}`
      g.textAlign = 'center'
      for (const a of AREAS) g.fillText(a.text, (a.x - ROOM.x0) * 64, (a.z - ROOM.z0) * 64)
      g.textAlign = 'left'
    })
  }

  // a line from a builder to the specialist it handed work to, with a parcel travelling along it
  let links = []
  let linkKey = ''
  const parcelGeo = new THREE.SphereGeometry(0.07, 12, 8)
  function drawLinks () {
    const list = crew.filter(c => c.parent && people.has(c.parent) && people.has(c.id))
    const key = list.map(c => `${c.parent}>${c.id}`).join()
    if (key === linkKey) return
    linkKey = key
    for (const l of links) { scene.remove(l.tube, l.dot); l.tube.geometry.dispose() }
    links = list.map(c => {
      const a = people.get(c.parent).seat
      const b = people.get(c.id).seat
      const curve = new THREE.QuadraticBezierCurve3(V(a.x, 1.15, a.desk), V((a.x + b.x) / 2, 3, (a.desk + b.desk) / 2), V(b.x, 1.15, b.desk))
      const m = new THREE.MeshBasicMaterial({ color: '#2f9e5b', transparent: true, opacity: 0.5, toneMapped: false })
      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.014, 6), m)
      const dot = new THREE.Mesh(parcelGeo, new THREE.MeshBasicMaterial({ color: '#2f9e5b', toneMapped: false }))
      scene.add(tube, dot)
      return { curve, tube, dot }
    })
  }

  // ---------- punishments and the boxing match: only for fun, nothing here reaches the agent ----------
  const gloveMat = mat('#c8202f', { roughness: 0.4 })
  const hatGeo = new THREE.ConeGeometry(0.115, 0.36, 20)
  const starMat = new THREE.MeshBasicMaterial({ color: '#ffc928', toneMapped: false })
  const starGeo = new THREE.OctahedronGeometry(0.035)
  const paperMat = mat('#ffffff', { roughness: 1, flatShading: true })
  const paperGeo = new THREE.IcosahedronGeometry(0.06, 0)
  const wear = (p, k, make) => { p.worn ||= {}; if (!p.worn[k]) p.worn[k] = make() }
  const bare = p => { for (const list of Object.values(p.worn || {})) for (const o of list) o.removeFromParent(); p.worn = null }
  const gloves = p => wear(p, 'gloves', () => p.arms.map(([, b]) => add(b, ball, gloveMat, [0, -0.36, 0], [0.098, 0.105, 0.098])))
  const hat = p => wear(p, 'hat', () => [add(p.head, hatGeo, mat('#fdfdfd'), [0, 0.27, 0.01]), add(p.head, ball, mat('#d23b3b'), [0, 0.45, 0.01], [0.03, 0.03, 0.03])])
  const stars = (p, on) => {
    if (on) wear(p, 'stars', () => { const g = new THREE.Group(); g.position.y = 0.24; p.head.add(g); for (let i = 0; i < 5; i++) { const a = i / 5 * Math.PI * 2; add(g, starGeo, starMat, [Math.cos(a) * 0.2, 0, Math.sin(a) * 0.2], [1, 1, 1], false) } return [g] })
    else if (p.worn?.stars) { p.worn.stars[0].removeFromParent(); delete p.worn.stars }
    if (p.worn?.stars) p.worn.stars[0].rotation.y = t * 5
  }
  // a comic word that pops up and fades
  const words = {}
  const pops = []
  function pop (word, at, color = '#ffd21f') {
    words[word] ||= paint(256, 128, (g, w, h) => {
      g.translate(w / 2, h / 2); g.rotate(-0.08)
      g.font = `900 66px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round'
      g.lineWidth = 16; g.strokeStyle = '#1b1b1f'; g.strokeText(word, 0, 0); g.fillStyle = color; g.fillText(word, 0, 0)
    })
    const o = new THREE.Sprite(new THREE.SpriteMaterial({ map: words[word], transparent: true, depthTest: false, toneMapped: false }))
    o.position.copy(at)
    scene.add(o)
    pops.push({ o, age: 0 })
  }
  const above = (p, y = 0.12) => p.head.getWorldPosition(V(0, 0, 0)).add(V(0, y, 0))
  const say = (p, text) => { if (p.said === text) return; p.said = text; if (p.data) onAct?.(p.data.id, text) }

  const matted = new THREE.Group()
  add(matted, box, mat('#2f5f9e', { roughness: 0.95 }), [0, 0.02, 0], [2.9, 0.04, 2.2])
  add(matted, box, mat('#e9edf2', { roughness: 0.95 }), [0, 0.023, 0], [2.6, 0.04, 1.9])
  for (const x of [-1.4, 1.4]) for (const z of [-1.05, 1.05]) add(matted, cyl, mat(x < 0 ? '#c8202f' : '#2456b8'), [x, 0.5, z], [0.045, 1, 0.045])
  for (const y of [0.45, 0.85]) {
    for (const z of [-1.05, 1.05]) add(matted, box, mat('#d8dde3'), [0, y, z], [2.8, 0.022, 0.022])
    for (const x of [-1.4, 1.4]) add(matted, box, mat('#d8dde3'), [x, y, 0], [0.022, 0.022, 2.1])
  }
  matted.position.set(RING.x, 0, RING.z)
  matted.visible = false
  scene.add(matted)

  let bout = null // { p, game, stage: 'go' | 'on' | 'over', at, side, hurt, foeHurt }
  const tell = () => { if (!bout) return onFight?.(null); const g = bout.game; onFight?.({ id: bout.p.data.id, stage: bout.stage, me: g.me, foe: g.foe, foeDoes: g.foeDoes, winner: g.winner }) }
  const goBack = p => { p.act = { kind: 'back' }; stars(p, false); bare(p); p.way = grid.path(p.root.position, { x: p.seat.x, z: p.seat.z + 0.8 }) }
  function stopAct (p) {
    if (bout?.p === p) { bout = null; matted.visible = false; stars(me, false); bare(me); tell() }
    if (!p.act) return
    p.act = null
    bare(p)
    say(p, '')
  }
  // where you stand and look from while somebody is punished: push-ups are seen from the side
  function watchAct (a) {
    const gym = a.kind === 'pushups'
    walk({ x: a.to.x + (gym ? 0.2 : -1.2), z: a.to.z + (gym ? -0.95 : 0.7) })
    Object.assign(cam, { dist: 5, pol: 1.1, az: gym ? 0.25 : 0.5 })
  }
  const slot = (list, kind) => list.find((_, i) => ![...people.values()].some(p => p.act?.kind === kind && p.act.slot === i))
  function send (p, kind, list) {
    const s = slot(list, kind)
    if (!s) return false
    p.act = { kind, slot: list.indexOf(s), to: s, n: 0, age: 0 }
    p.way = grid.path(p.root.position, s)
    p.sits = false
    return true
  }
  // kind: 'paper' | 'pushups' | 'corner'. Says why not, or ''
  function punish (id, kind) {
    const p = people.get(id)
    if (!p) return 'They just left'
    if (p.act || p.way?.length) return 'Give them a moment'
    if (bout) return 'Finish the fight first'
    if (kind === 'paper') { p.act = { kind, age: 0, n: 0 }; visit(id); say(p, 'Uh oh') } else {
      if (!send(p, kind, kind === 'pushups' ? GYM : CORNER)) return 'No room left for that. Wait until somebody is back'
      visiting = id
      watchAct(p.act)
      say(p, kind === 'pushups' ? 'Yes boss, on my way' : 'The corner? Fine')
    }
    return ''
  }
  function fight (id) {
    const p = people.get(id)
    if (!p) return 'They just left'
    if (bout || (p.act && p.act.kind !== 'boxing') || p.way?.length) return 'Give them a moment'
    p.act = { kind: 'boxing' }
    p.sits = false
    p.way = grid.path(p.root.position, { x: RING.x - 0.42, z: RING.z })
    bout = { p, game: createFight(), stage: 'go', at: 0, side: 0, punched: 9, hurt: 9, foeHurt: 9 }
    matted.visible = true
    visiting = id
    keys.clear()
    walk({ x: RING.x + 0.42, z: RING.z })
    Object.assign(cam, { dist: camera.aspect < 0.8 ? 7.4 : 4.6, pol: 1.2, az: 0.12 })
    gloves(p); gloves(me)
    say(p, 'Bring it on')
    tell()
    return ''
  }
  // both are still in the ring
  function rematch () {
    if (bout?.stage !== 'over') return
    Object.assign(bout, { game: createFight(), stage: 'go', at: 0, punched: 9, hurt: 9, foeHurt: 9 })
    say(bout.p, 'Again? Sure')
    tell()
  }
  function leaveFight () { if (!bout) return; const p = bout.p; const won = bout.game.winner; stopAct(p); goBack(p); say(p, won === 'me' ? 'Okay, okay, you win' : won ? 'Back to work, champ' : 'Saved by the bell') }
  function punch () {
    if (bout?.stage !== 'on') return
    const hit = bout.game.punch()
    if (!hit) return
    bout.side = 1 - bout.side
    bout.punched = 0
    if (hit !== 'guarded') bout.foeHurt = 0
    pop(hit === 'guarded' ? 'BLOCK' : hit === 'big' ? 'KAPOW' : ['POW', 'BAM', 'BOP'][Math.floor(Math.random() * 3)], above(bout.p), hit === 'guarded' ? '#c9d3de' : hit === 'big' ? '#ff7a2f' : undefined)
    ended()
    tell()
  }
  const guard = on => { if (bout?.stage === 'on') bout.game.block(on) }
  function ended () {
    if (!bout.game.winner || bout.stage === 'over') return
    bout.stage = 'over'
    pop('K.O.', V(RING.x, 1.95, RING.z), '#ff4b3a')
    say(bout.p, bout.game.winner === 'me' ? 'Ouch' : 'Who is the boss now?')
  }
  function boxing (dt) {
    const { p, game } = bout
    const there = !p.way?.length && !me.way?.length
    if (bout.stage === 'go') {
      if (!there) return
      bout.at += dt
      if (bout.at > 0.7) { bout.stage = 'on'; pop('FIGHT', V(RING.x, 1.9, RING.z)); say(p, ''); tell() }
    }
    for (const k of ['punched', 'hurt', 'foeHurt']) bout[k] += dt
    if (bout.stage === 'on') {
      const was = game.foeDoes
      const got = game.step(dt)
      if (got === 'hit') { bout.hurt = 0; pop('OOF', above(me), '#ff7a7a') } else if (got) pop('BLOCK', above(me), '#c9d3de')
      ended()
      if (got || game.foeDoes !== was) tell()
    }
    const at = [[p, -0.42, -Math.PI / 2], [me, 0.42, Math.PI / 2]]
    for (const [who, dx, face] of at) {
      if (who.way?.length) continue
      const o = who.root.position
      o.x = ease(o.x, RING.x + dx, 10, dt); o.z = ease(o.z, RING.z, 10, dt)
      who.root.rotation.y = turn(who.root.rotation.y, face, 12, dt)
    }
    const down = bout.stage === 'over'
    const won = game.winner === 'me'
    if (!me.way?.length) pose(me, down ? (won ? 'cheer' : 'knockedOut') : bout.punched < 0.16 ? `jab${bout.side}` : bout.hurt < 0.25 ? 'flinch' : game.guard ? 'cover' : 'guardUp', t, dt)
    if (!p.way?.length) pose(p, down ? (won ? 'knockedOut' : 'cheer') : game.foeDoes === 'strike' ? 'jab1' : bout.foeHurt < 0.2 ? 'flinch' : { windup: 'windup', guard: 'cover', dizzy: 'dizzy' }[game.foeDoes] || 'guardUp', t, dt)
    stars(p, down ? won : game.foeDoes === 'dizzy')
    stars(me, down && !won)
  }
  // one frame of somebody's punishment; false when they are to do what they always do
  function acting (p, dt) {
    const a = p.act
    if (!a || a.kind === 'boxing') return !!a
    if (a.kind === 'back') { p.act = null; setTimeout(() => { if (!p.act) say(p, '') }, 1500); return false }
    a.age += dt
    if (a.kind === 'paper') {
      a.hit = (a.hit ?? 9) + dt
      if (!a.go) { if (me.way?.length) { a.age = 0; return false } a.go = true; a.age = 0 }
      if (a.age > 0.55 && a.n < 3 && !a.ball) {
        a.ball = add(scene, paperGeo, paperMat, [0, 0, 0])
        a.from = me.root.position.clone().add(V(0, 1.75, 0)); a.fly = 0
      }
      if (a.ball) {
        a.fly += dt / 0.34
        const to = p.head.getWorldPosition(V(0, 0, 0))
        a.ball.position.lerpVectors(a.from, to, Math.min(1, a.fly)); a.ball.position.y += Math.sin(Math.min(1, a.fly) * Math.PI) * 0.22; a.ball.rotation.x = a.ball.rotation.z = t * 14
        if (a.fly >= 1) { a.ball.removeFromParent(); a.ball = null; a.n++; a.age = 0; a.hit = 0; pop('BONK', above(p).add(V(0.5, 0, 0))); say(p, ['Hey!', 'Okay, I get it!', 'I will fix it, promise'][a.n - 1]) }
      }
      if (a.n >= 3 && a.age > 1.6) { p.act = null; say(p, '') }
      if (a.hit > 0.5) return false
      pose(p, 'bonk', t, dt)
      return true
    }
    const o = p.root.position
    o.x = ease(o.x, a.to.x, 8, dt); o.z = ease(o.z, a.to.z, 8, dt)
    p.root.rotation.y = turn(p.root.rotation.y, a.kind === 'pushups' ? Math.PI / 2 : 0, 8, dt)
    if (a.done) { pose(p, 'sorry', t, dt); if (a.age > 1.6) goBack(p); return true }
    if (a.kind === 'pushups') {
      a.n = Math.min(PUSHUPS, Math.max(0, a.age - 0.8) / 1.15)
      say(p, `Push-up ${Math.min(PUSHUPS, Math.floor(a.n) + 1)} of ${PUSHUPS}`)
      if (a.n >= PUSHUPS) { a.done = true; a.age = 0; say(p, "Sorry boss, won't happen again") }
      pose(p, 'pushup', t, dt)
    } else {
      hat(p)
      const left = Math.ceil(CORNER_SECONDS - a.age)
      say(p, `In the corner, ${Math.max(1, left)} s`)
      if (left <= 0) { a.done = true; a.age = 0; say(p, 'I have thought about it. Sorry') }
      pose(p, 'corner', t, dt)
    }
    return true
  }

  // ---------- the manager and the camera ----------
  const me = makePerson('manager-7', { shirt: '#2b3646', tie: true })
  me.root.position.set(ENTRY.x, 0, ENTRY.z)
  const cam = { az: 0.12, pol: 0.92, dist: 13, at: V(0, 0.8, 0), over: true, shift: 0, drop: 0 }
  const eased = { az: 0.12, pol: 0.86, dist: 30, at: V(-0.4, 0.3, -0.6), shift: 0, drop: 0 }
  const keys = new Set()
  let visiting = ''
  const MOVE = { KeyW: [0, 1], ArrowUp: [0, 1], KeyS: [0, -1], ArrowDown: [0, -1], KeyA: [-1, 0], ArrowLeft: [-1, 0], KeyD: [1, 0], ArrowRight: [1, 0] }
  const typing = e => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName) || e.target?.isContentEditable
  const down = e => {
    if (bout && !typing(e) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.code === 'Escape') return leaveFight()
      if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) punch(); return }
      if (e.key === 'Shift' || e.code === 'KeyB') return guard(true)
      if (MOVE[e.code]) return e.preventDefault()
    }
    if (!MOVE[e.code] || typing(e) || e.ctrlKey || e.metaKey || e.altKey) return
    e.preventDefault()
    keys.add(e.code)
    me.way = null
    visiting = ''
    if (cam.over) { cam.over = false }
    onWalk?.()
  }
  const up = e => { keys.delete(e.code); if (e.key === 'Shift' || e.code === 'KeyB') guard(false) }
  const blur = () => { keys.clear(); guard(false) }
  addEventListener('keydown', down); addEventListener('keyup', up); addEventListener('blur', blur)

  const ray = new THREE.Raycaster()
  const pick = e => {
    const r = canvas.getBoundingClientRect()
    ray.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, 1 - (e.clientY - r.top) / r.height * 2), camera)
    const hit = ray.intersectObjects([...hits.filter(h => [...seats.values()].some(s => s.hit === h && s.id)), floor, ...(backWall.visible ? [board] : [])], false)[0]
    if (!hit) return {}
    if (hit.object === board) return { board: true }
    if (hit.object === floor) return { point: hit.point }
    return { id: [...seats.values()].find(s => s.hit === hit.object)?.id }
  }
  const touches = new Map()
  let moved = 0
  let pinch = 0
  const pd = e => { touches.set(e.pointerId, [e.clientX, e.clientY]); canvas.setPointerCapture(e.pointerId); if (touches.size === 1) moved = 0; pinch = 0 }
  const pm = e => {
    const last = touches.get(e.pointerId)
    if (!last) { if (e.pointerType === 'mouse') { const h = pick(e); canvas.style.cursor = h.id || h.board ? 'pointer' : 'grab' } return }
    const [dx, dy] = [e.clientX - last[0], e.clientY - last[1]]
    touches.set(e.pointerId, [e.clientX, e.clientY])
    moved += Math.abs(dx) + Math.abs(dy)
    if (touches.size === 2) {
      const [a, b] = [...touches.values()]
      const d = Math.hypot(a[0] - b[0], a[1] - b[1])
      if (pinch) zoom(pinch / d)
      pinch = d
    } else if (moved > 6) { cam.az -= dx * 0.006; cam.pol = Math.min(1.42, Math.max(0.25, cam.pol - dy * 0.005)); canvas.style.cursor = 'grabbing' }
  }
  const pu = e => {
    const one = touches.size === 1
    touches.delete(e.pointerId)
    if (e.type !== 'pointerup' || !one || moved > 6 || bout) return
    const h = pick(e)
    if (h.board) onBoard?.()
    else if (h.id) onSelect?.(h.id)
    else if (h.point) { visiting = ''; onSelect?.(''); walk(h.point) }
  }
  const zoom = k => { cam.dist = Math.min(50, Math.max(2.4, cam.dist * k)) }
  const wh = e => { e.preventDefault(); zoom(Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * 0.003)) }
  canvas.addEventListener('pointerdown', pd); canvas.addEventListener('pointermove', pm); canvas.addEventListener('pointerup', pu); canvas.addEventListener('pointercancel', pu)
  canvas.addEventListener('wheel', wh, { passive: false })
  function walk (to) {
    me.way = grid.path(me.root.position, to)
    if (cam.over) { cam.over = false; cam.dist = Math.min(cam.dist, 11) }
    onWalk?.()
  }
  // go and stand beside somebody, close enough to read the screen
  function visit (id) {
    const p = people.get(id)
    if (!p || bout) return
    visiting = id
    if (p.act?.to) return watchAct(p.act)
    walk({ x: p.seat.x - 0.85, z: p.seat.z + 0.3 })
    cam.dist = Math.min(cam.dist, 4.4)
    cam.pol = 0.98
    cam.az = 0.62
  }
  function overview () { if (bout) leaveFight(); visiting = ''; cam.over = true; fit() }
  // the whole office in view: from the front, or on a tall screen from the side, where the room is deeper than wide
  function fit () {
    const a = camera.aspect
    if (a < 0.8) Object.assign(cam, { az: 1.45, pol: 0.62, dist: Math.min(50, 24 / a) }); else Object.assign(cam, { az: 0.12, pol: 0.86, dist: Math.min(44, Math.max(22, 37 / a)) })
  }

  let night = null
  function setDark (on) {
    if (night === on) return
    night = on
    const c = on ? NIGHT : DAY
    scene.background = new THREE.Color(c.sky)
    wallMat.color.set(c.wall)
    hemi.intensity = c.hemi; hemi.groundColor.set(c.ground)
    sun.intensity = c.sun; sun.color.set(c.sunColor)
    lampMat.emissiveIntensity = c.glow * 2.4
    for (const l of lamps) l.intensity = c.glow * 26
    outTex.redraw((g, w, h) => { const k = g.createLinearGradient(0, 0, 0, h); k.addColorStop(0, c.out[0]); k.addColorStop(1, c.out[1]); g.fillStyle = k; g.fillRect(0, 0, w, h) })
    drawFloor(c)
  }

  let size = [0, 0]
  function resize () {
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    if (!w || !h || (size[0] === w && size[1] === h)) return
    size = [w, h]
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    if (cam.over) { fit(); if (first) Object.assign(eased, { az: cam.az, pol: cam.pol, dist: cam.dist * 1.15 }) }
  }
  const watch = new ResizeObserver(resize)
  watch.observe(canvas)

  // ---------- every frame ----------
  let last = performance.now()
  let t = 0
  let raf = 0
  let n = 0
  let slow = 33
  let easier = 0
  const head = V(0, 0, 0)
  function frame (ts) {
    raf = requestAnimationFrame(frame)
    const since = ts - last
    const lively = keys.size || me.way?.length || touches.size || leaving.size || bout || pops.length || [...people.values()].some(p => p.act)
    if (document.hidden || since < (lively ? 14 : 30)) return // 30 a second is enough while you stand still
    last = ts
    const dt = Math.min(0.06, since / 1000)
    t += dt

    // the manager
    let walks = false
    if (keys.size) {
      let [x, y] = [0, 0]
      for (const k of keys) { x += MOVE[k][0]; y += MOVE[k][1] }
      const l = Math.hypot(x, y)
      if (l) {
        const [s, c] = [Math.sin(cam.az), Math.cos(cam.az)]
        const [dx, dz] = [(x * c - y * s) / l, (-x * s - y * c) / l]
        const at = me.root.position
        const d = 3.4 * dt
        if (grid.free(at.x + dx * d, at.z)) at.x += dx * d
        if (grid.free(at.x, at.z + dz * d)) at.z += dz * d
        me.root.rotation.y = turn(me.root.rotation.y, Math.atan2(-dx, -dz), 12, dt)
        walks = true
      }
    } else walks = follow(me, dt, 3.6)
    const seen = visiting && people.get(visiting)
    const aim = seen && (seen.act?.to || seen.act?.kind === 'back' ? seen.root.position : { x: seen.seat.x, z: seen.act ? seen.seat.z : seen.seat.desk })
    if (!walks && aim && !bout) me.root.rotation.y = turn(me.root.rotation.y, Math.atan2(me.root.position.x - aim.x, me.root.position.z - aim.z), 6, dt)
    const a = seen?.act
    if (walks || !bout) pose(me, walks ? 'walk' : a?.kind === 'paper' && a.go && a.n < 3 ? (a.ball || a.age < 0.12 ? 'throwOut' : 'throwBack') : a?.to ? 'arms' : 'stand', t, dt)

    for (const p of people.values()) {
      const s = p.seat
      if (follow(p, dt, 2.3)) { pose(p, 'walk', t + p.phase, dt); s.ring.visible = false; continue }
      if (acting(p, dt)) continue
      p.sits = true
      const at = p.root.position
      at.x = ease(at.x, s.x, 7, dt); at.z = ease(at.z, s.z, 7, dt)
      p.root.rotation.y = turn(p.root.rotation.y, 0, 8, dt)
      s.ring.visible = true
      s.ring.material.opacity = p.data.state === 'asking' && !calm ? 0.55 + Math.sin(t * 4) * 0.4 : p.data.state === 'resting' ? 0.25 : 0.85
      pose(p, p.data.state, calm ? p.phase : t, dt)
    }
    if (bout) boxing(dt)
    for (let i = pops.length - 1; i >= 0; i--) {
      const { o } = pops[i]
      const age = pops[i].age += dt
      const k = calm ? 1 : Math.min(1, age / 0.1) * (1 + Math.max(0, 0.14 - age) * 2)
      o.scale.set(0.62 * k, 0.31 * k, 1)
      o.position.y += dt * 0.35
      o.material.opacity = Math.max(0, 1 - Math.max(0, age - 0.4) / 0.35)
      if (age > 0.75) { scene.remove(o); o.material.dispose(); pops.splice(i, 1) }
    }
    for (const p of leaving) {
      if (follow(p, dt, 2.6)) { pose(p, 'walk', t + p.phase, dt); continue }
      scene.remove(p.root)
      leaving.delete(p)
    }
    for (const s of seats.values()) {
      const p = s.id && people.get(s.id)
      const wide = p?.sits ? -0.26 : 1.5
      s.lid.rotation.x = ease(s.lid.rotation.x, wide, 6, dt)
    }
    links.forEach((l, i) => l.curve.getPoint(calm ? 0.5 : (t * 0.35 + i * 0.3) % 1, l.dot.position))

    // the camera
    if (cam.over) cam.at.set(-0.2, 0.2, -0.4); else {
      cam.at.set(me.root.position.x, 1, me.root.position.z)
      if (bout) cam.at.set(RING.x, 0.95, RING.z)
      else if (aim) cam.at.set(aim.x, seen.act?.kind === 'pushups' ? 0.6 : 0.92, aim.z + (seen.act ? 0 : 0.2))
    }
    const r = calm ? 60 : 4.5
    eased.at.lerp(cam.at, 1 - Math.exp(-r * dt))
    for (const k of ['az', 'pol', 'dist', 'shift', 'drop']) eased[k] = ease(eased[k], cam[k], touches.size ? 22 : r, dt)
    const sp = Math.sin(eased.pol)
    camera.position.set(eased.at.x + eased.dist * sp * Math.sin(eased.az), Math.max(0.35, eased.at.y + eased.dist * Math.cos(eased.pol)), eased.at.z + eased.dist * sp * Math.cos(eased.az))
    camera.lookAt(eased.at)
    if (size[0]) camera.setViewOffset(size[0], size[1], eased.shift, eased.drop, size[0], size[1])
    for (const w of walls) w.g.visible = head.copy(camera.position).sub(w.at).dot(w.n) > 0

    n++
    if (n % 2) sun.shadow.needsUpdate = true
    renderer.render(scene, camera)
    // a busy computer: fewer pixels first, then no shadows
    slow = ease(slow, since, 1.2, dt)
    if (n > 90 && slow > 60 && easier < 2) { easier++; n = 0; slow = 33; if (easier === 1) { renderer.setPixelRatio(1); renderer.setSize(size[0], size[1], false) } else sun.castShadow = false }
    // where each label belongs on the screen
    for (const [id, p] of people) {
      head.set(p.root.position.x, p.sits ? 1.52 : p.act?.kind === 'pushups' && !p.way?.length ? 1.05 : p.worn?.hat ? 2.2 : 1.9, p.root.position.z)
      const far = head.distanceTo(camera.position)
      head.project(camera)
      place?.(id, (head.x + 1) / 2 * size[0], (1 - head.y) / 2 * size[1], head.z < 1 && Math.abs(head.x) < 1.1 && Math.abs(head.y) < 1.1, far)
    }
  }
  setDark(dark)
  resize()
  raf = requestAnimationFrame(frame)

  return {
    sync, setDark, visit, overview, walk, punish, fight, punch, guard, rematch, leaveFight,
    setShift: (x, y) => { cam.shift = x; cam.drop = y },
    stats: () => ({ calls: renderer.info.render.calls, triangles: renderer.info.render.triangles, me: me.root.position.toArray(), people: people.size, over: cam.over, ms: Math.round(slow), easier }),
    dispose () {
      cancelAnimationFrame(raf)
      watch.disconnect()
      removeEventListener('keydown', down); removeEventListener('keyup', up); removeEventListener('blur', blur)
      scene.traverse(o => { o.geometry?.dispose(); for (const m of [o.material].flat()) { m?.map?.dispose(); m?.dispose() } })
      renderer.dispose()
      renderer.forceContextLoss()
    }
  }
}
