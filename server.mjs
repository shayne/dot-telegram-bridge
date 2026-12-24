import { createServer } from 'node:http'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { config, equal } from './config.mjs'
import { Bridge } from './bridge.mjs'
import { tools, events, info, capabilities } from './catalog.mjs'

async function rpc(q, bridge) {
  if (q?.jsonrpc !== '2.0' || typeof q.method !== 'string')
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  const base = { jsonrpc: '2.0', id: q.id }
  const ok = (result) => ({ ...base, result })
  const p = q.params
  switch (q.method) {
    case 'initialize':
      return ok({
        protocolVersion: ['2025-11-25', '2025-06-18', '2025-03-26'].includes(p?.protocolVersion)
          ? p.protocolVersion
          : '2025-11-25',
        serverInfo: info,
        capabilities,
      })
    case 'server/discover':
      return ok({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        serverInfo: info,
        capabilities,
      })
    case 'ping':
      return ok({})
    case 'tools/list':
      return ok({ tools })
    case 'events/list':
      return ok({ events })
    case 'events/subscribe':
    case 'events/unsubscribe':
      return { ...base, ...(await bridge.subscribe(q.method, p)) }
    case 'tools/call':
      try {
        const result = await bridge.tool(p.name, p.arguments)
        return ok({
          content: Array.isArray(result) ? result : [{ type: 'text', text: JSON.stringify(result) }],
        })
      } catch {
        return ok({
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Check the reference, arguments, file availability and reply state. Never resend an uncertain reply.',
            },
          ],
        })
      }
    default:
      return { ...base, error: { code: -32601, message: 'Method not found' } }
  }
}

export function server(cfg, bridge, jwks = createRemoteJWKSet(cfg.jwks)) {
  const metadata = {
    resource: cfg.resource,
    authorization_servers: [cfg.issuer],
    scopes_supported: ['telegram'],
  }
  async function authorized(header) {
    const match = /^Bearer ([\w.-]+)$/i.exec(header || '')
    if (!match) return false
    try {
      const { payload } = await jwtVerify(match[1], jwks, {
        issuer: cfg.issuer,
        audience: cfg.resource,
        subject: cfg.subject,
        requiredClaims: ['exp', 'scope'],
        algorithms: ['RS256', 'ES256', 'EdDSA'],
      })
      return typeof payload.scope === 'string' && payload.scope.split(' ').includes('telegram')
    } catch {
      return false
    }
  }
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(value === undefined ? undefined : JSON.stringify(value))
    }
    try {
      if (
        req.method === 'GET' &&
        ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(
          req.url,
        )
      )
        return send(200, metadata)
      if (!['/telegram', '/mcp'].includes(req.url)) return send(404)
      if (req.method !== 'POST') return send(405)
      if (req.headers.origin && req.headers.origin !== cfg.publicOrigin) return send(403)
      if (req.url === '/telegram') {
        if (!equal(cfg.secret, req.headers['x-telegram-bot-api-secret-token'])) return send(403)
      } else if (!(await authorized(req.headers.authorization))) {
        res.setHeader(
          'WWW-Authenticate',
          'Bearer resource_metadata="' +
            cfg.publicOrigin +
            '/.well-known/oauth-protected-resource/mcp", scope="telegram"',
        )
        return send(401)
      }
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return send(415)
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 65536) return send(413)
        chunks.push(chunk)
      }
      let q
      try {
        q = JSON.parse(Buffer.concat(chunks).toString())
      } catch {
        return send(400)
      }
      if (req.url === '/telegram') return send(bridge.ingest(q))
      if (q?.method?.startsWith?.('notifications/')) return send(202)
      if (!['string', 'number'].includes(typeof q?.id)) return send(400)
      return send(200, await rpc(q, bridge))
    } catch {
      send(500)
    }
  })
}

if (import.meta.main) {
  process.umask(0o077)
  const cfg = config(process.env)
  mkdirSync(dirname(cfg.path), { recursive: true })
  const bridge = new Bridge(cfg)
  const http = server(cfg, bridge)
  http.listen(cfg.port, process.env.LISTEN_HOST === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1')
  setInterval(() => bridge.drain().catch(() => console.error('Inbox processing failed')), 1000)
}
