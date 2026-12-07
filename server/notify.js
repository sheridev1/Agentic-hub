import * as webpush from 'web-push'
import { load, save } from './store.js'

const vapid = load('vapid.json', null) || webpush.generateVAPIDKeys()
save('vapid.json', vapid)
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:agent-hub@example.com', vapid.publicKey, vapid.privateKey)

export const vapidPublicKey = vapid.publicKey
let subs = load('push.json', [])

export function subscribe (sub) {
  subs = [...subs.filter(s => s.endpoint !== sub.endpoint), sub]
  save('push.json', subs)
}

export async function notify ({ title, body, chatId, chat = false, url }) {
  const payload = JSON.stringify({ title, body: body.slice(0, 180), url: url || (chatId ? `/#/chat/${chatId}` : '/'), tag: chatId })
  const gone = []
  await Promise.all(subs.map(s => webpush.sendNotification(s, payload).catch(e => {
    if (e.statusCode === 404 || e.statusCode === 410) gone.push(s.endpoint)
    else console.warn('push failed:', e.statusCode || e.message)
  })))
  if (gone.length) {
    subs = subs.filter(s => !gone.includes(s.endpoint))
    save('push.json', subs)
  }
  if (chat && process.env.GCHAT_WEBHOOK_URL) {
    await fetch(process.env.GCHAT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ text: `*${title}*\n${body.slice(0, 1500)}` })
    }).catch(e => console.warn('google chat webhook failed:', e.message))
  }
}
