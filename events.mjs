import { lookup } from 'node:dns'
import { isIP } from 'node:net'
import { randomUUID, createHmac } from 'node:crypto'
import ipaddr from 'ipaddr.js'
import { Agent, fetch } from 'undici'
import { equal } from './config.mjs'

export function publicAddress(ip) {
  const addr = ipaddr.parse(ip)
  return addr.range() === 'unicast' && (addr.kind() === 'ipv4' || addr.match(ipaddr.parse('2000::'), 3))
}

// Run inside the TLS connector so the address checked is the address dialed.
// Retain the hostname for SNI and certificate verification.
const dispatcher = new Agent({
  connect: {
    lookup(host, opts, done) {
      lookup(host, { all: true }, (err, answers) => {
        if (err || !answers.length || answers.some((a) => !publicAddress(a.address)))
          return done(Error('Invalid destination'))
        if (opts.all) return done(null, answers)
        done(null, answers[0].address, answers[0].family)
      })
    },
  },
})

export function validURL(value, origin) {
  if (typeof value !== 'string' || value.length > 2048) return false
  const url = URL.parse(value)
  return (
    url?.protocol === 'https:' &&
    url.href === value &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.port &&
    !isIP(url.hostname) &&
    !url.hostname.startsWith('[') &&
    url.hostname.includes('.') &&
    (!origin || url.origin === origin)
  )
}

export function validSecret(secret) {
  if (typeof secret !== 'string' || !/^whsec_[a-zA-Z0-9+/]{32,88}={0,2}$/.test(secret)) return false
  const data = Buffer.from(secret.slice(6), 'base64')
  return data.length >= 24 && data.length <= 64 && data.toString('base64') === secret.slice(6)
}

export async function publish(sub, event, transport = fetch) {
  const challenge = event ? null : randomUUID()
  const body = JSON.stringify(event ?? { type: 'verification', challenge })
  const id = event?.eventId ?? randomUUID()
  const ts = String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', Buffer.from(sub.secret.slice(6), 'base64'))
    .update([id, ts, body].join('.'))
    .digest('base64')
  const response = await transport(sub.url, {
    method: 'POST',
    body,
    dispatcher,
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': ts,
      'webhook-signature': 'v1,' + signature,
      'X-MCP-Subscription-Id': sub.id,
    },
  })
  if (!response.ok || event) {
    await response.body?.cancel()
    return response.ok
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 2048) return false
    chunks.push(chunk)
  }
  return equal(challenge, JSON.parse(Buffer.concat(chunks).toString()).challenge)
}
