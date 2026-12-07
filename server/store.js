import fs from 'node:fs'
import path from 'node:path'
import { root } from './config.js'

const dir = path.join(root, 'data')
fs.mkdirSync(dir, { recursive: true })
const file = name => path.join(dir, name)

export function load (name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file(name), 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return fallback
    throw new Error(`data/${name} is unreadable (${e.message}); fix or move it before starting`)
  }
}

export function save (name, value) {
  fs.writeFileSync(file(name) + '.tmp', JSON.stringify(value, null, 2))
  fs.renameSync(file(name) + '.tmp', file(name))
}

export const append = (name, value) => fs.appendFileSync(file(name), JSON.stringify(value) + '\n')

export function tail (name, n) {
  try {
    return fs.readFileSync(file(name), 'utf8').trim().split('\n').slice(-n).reverse().map(l => JSON.parse(l))
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw e
  }
}
