import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { SignJWT, generateKeyPair } from 'jose'
import { Bridge } from '../bridge.mjs'
import { server } from '../server.mjs'
import { config } from '../config.mjs'
import { register } from '../webhook.mjs'
import { publicAddress, validURL } from '../events.mjs'

// Synthetic solid blue 16 × 16 JPEG, no EXIF.
const jpeg =
  '/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAABQcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCOAL+Kf//Z'

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-bridge-test-'))
  const cfg = config({
    PUBLIC_ORIGIN: 'https://bridge.example.org',
    OAUTH_ISSUER: 'https://auth.example.org/',
    OAUTH_JWKS_URI: 'https://auth.example.org/jwks',
    OAUTH_SUBJECT: 'sample-owner',
    TELEGRAM_OWNER_ID: '42',
    TELEGRAM_BOT_TOKEN: '123:' + randomBytes(24).toString('hex'),
    WEBHOOK_SECRET: randomBytes(24).toString('hex'),
    DATA_KEY: randomBytes(32).toString('hex'),
    DB_PATH: join(dir, 'test.sqlite'),
  })
  const { publicKey, privateKey } = await generateKeyPair('ES256')
  const jwt = (overrides = {}) =>
    new SignJWT({
      iss: cfg.issuer,
      sub: cfg.subject,
      aud: cfg.resource,
      scope: 'telegram',
      exp: Math.floor(Date.now() / 1000) + 60,
      ...overrides,
    })
      .setProtectedHeader({ alg: 'ES256' })
      .sign(privateKey)
  const token = await jwt()
  const events = [],
    actions = [],
    sent = []
  const secret = randomBytes(32)
  const sub = {
    name: 'message.created',
    arguments: {},
    delivery: {
      mode: 'webhook',
      url: 'https://receiver.example.org/events',
      secret: 'whsec_' + secret.toString('base64'),
    },
  }
  const flags = {}
  const callback = async (url, { headers, body, redirect }) => {
    assert.equal(url, sub.delivery.url)
    assert.equal(redirect, 'error')
    const id = headers['webhook-id']
    const mac = createHmac('sha256', secret)
      .update([id, headers['webhook-timestamp'], body].join('.'))
      .digest('base64')
    assert.equal(headers['webhook-signature'], 'v1,' + mac)
    const message = JSON.parse(body)
    if (message.type === 'verification')
      return Response.json({ challenge: flags.wrong ? 'wrong' : message.challenge })
    assert.equal(message.eventId, id)
    events.push(message)
    return new Response(null, { status: flags.retry ? 503 : 204 })
  }
  const photo = Buffer.from(jpeg, 'base64')
  const telegram = async (url, options) => {
    if (url === 'https://files.oaiusercontent.com/sample') return new Response(photo)
    if (url.endsWith('/getFile') && JSON.parse(options.body).file_id === 'oversized')
      return Response.json({ ok: true, result: { file_id: 'oversized', file_size: 4000000 } })
    if (url.endsWith('/getFile'))
      return Response.json({
        ok: true,
        result: { file_id: 'refreshed', file_unique_id: 'stable', file_path: 'photos/sample.jpg' },
      })
    if (url.endsWith('/photos/sample.jpg')) return new Response(photo)
    if (url === 'https://api.telegram.org/bot' + cfg.token + '/sendChatAction') {
      actions.push(JSON.parse(options.body))
      if (flags.failActivity) throw Error('Activity transport unavailable')
      return Response.json({ ok: true, result: true })
    }
    assert.ok(url.endsWith('/sendMessage') || url.endsWith('/sendPhoto'))
    if (url.endsWith('/sendPhoto')) assert.equal(actions.at(-1)?.action, 'upload_photo')
    sent.push(typeof options.body === 'string' ? JSON.parse(options.body) : options.body)
    if (flags.lose) throw Error()
    return Response.json({ ok: true, result: { message_id: 6, chat: { id: 42 } } })
  }
  let bridge, http, base
  const restart = async () => {
    http?.close()
    bridge?.db.close()
    bridge = new Bridge(cfg, { telegram, callback })
    http = server(cfg, bridge, publicKey)
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    base = 'http://127.0.0.1:' + http.address().port
  }
  await restart()
  t.after(() => {
    http.close()
    bridge.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const post = (path, body, headers) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  const mcp = (method, params = {}, bearer = token) =>
    post('/mcp', { id: 1, jsonrpc: '2.0', method, params }, { authorization: 'Bearer ' + bearer })
  const call = async (...args) => (await mcp(...args)).json()
  const tool = async (name, args) => (await call('tools/call', { name, arguments: args })).result
  const update = (changes = {}, secret = cfg.secret, id = 5) =>
    post(
      '/telegram',
      {
        update_id: id,
        message: {
          date: Math.floor(Date.now() / 1000),
          message_id: 12,
          chat: { type: 'private', id: 42 },
          from: { id: 42, is_bot: false },
          text: 'sample text',
          ...changes,
        },
      },
      { 'X-Telegram-Bot-Api-Secret-Token': secret },
    )
  return {
    get bridge() {
      return bridge
    },
    cfg,
    flags,
    events,
    actions,
    sent,
    jwt,
    sub,
    restart,
    mcp,
    call,
    tool,
    update,
  }
}

test('authenticated private DMs only, signed callbacks, replay and revocation', async (t) => {
  const f = await fixture(t)
  const { call, sub, update, events, tool, sent, flags } = f
  for (const claims of [
    { sub: 'other' },
    { aud: 'another-resource' },
    { exp: 1 },
    { iss: 'wrong' },
    { scope: 'profile' },
  ])
    assert.equal((await f.mcp('events/subscribe', sub, await f.jwt(claims))).status, 401)
  assert.equal((await f.mcp('tools/list', {}, 'invalid')).status, 401)
  const { tools } = (await call('tools/list')).result
  assert.ok(tools.every((t) => t._meta.securitySchemes[0].scopes.includes('telegram')))
  assert.deepEqual(tools.find((t) => t.name === 'telegram_reply_file')._meta['openai/fileParams'], [
    'file',
  ])
  assert.equal((await call('events/list')).result.events[0].name, sub.name)
  flags.wrong = true
  assert.equal((await call('events/subscribe', sub)).error.code, -32015)
  assert.equal((await update()).status, 503)
  flags.wrong = false
  assert.ok((await call('events/subscribe', sub)).result.id)
  assert.equal((await update({}, 'forged')).status, 403)
  for (const patch of [
    { from: { id: 43, is_bot: false } },
    { chat: { id: 43, type: 'private' } },
    { from: { id: 43, is_bot: false }, chat: { id: 43, type: 'private' } },
    { from: { id: 42, is_bot: true } },
    { chat: { type: 'group', id: 42 } },
    { forward_origin: {} },
    { date: 1 },
  ])
    await update(patch)
  await f.bridge.drain()
  assert.equal(events.length, 0)
  assert.deepEqual(f.actions, [])
  await update()
  assert.deepEqual(f.actions, [{ chat_id: 42, action: 'typing' }])
  await update({ message_id: 13 })
  await update({}, undefined, 6)
  assert.equal(f.actions.length, 1)
  flags.retry = true
  await f.bridge.drain()
  assert.equal(events.length, 1)
  const { ref } = events[0].data
  assert.deepEqual(events[0].data, { ref })
  assert.ok(!JSON.stringify(events).includes('sample text'))
  assert.ok(!f.bridge.db.prepare('SELECT body FROM inbox').get().body.includes('sample text'))
  flags.retry = false
  await f.restart()
  f.bridge.db.exec('UPDATE inbox SET due=0')
  await f.bridge.drain()
  assert.deepEqual(events[1], events[0])
  const read = () => tool('telegram_get_message', { ref })
  assert.equal(JSON.parse((await read()).content[0].text).text, 'sample text')
  const reply = (args) => tool('telegram_reply', { ref, text: '🌲 **test**', ...args })
  assert.equal((await reply({ chat_id: 99 })).isError, true)
  flags.lose = true
  await Promise.all([reply(), reply()])
  await f.restart()
  assert.equal(JSON.parse((await reply()).content[0].text).state, 'uncertain')
  assert.equal((await reply({ text: 'different' })).isError, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chat_id, 42)
  assert.equal(sent[0].reply_parameters.message_id, 12)
  assert.deepEqual(sent[0].entities, [{ type: 'bold', offset: 3, length: 4 }])
  const { secret, ...delivery } = sub.delivery
  assert.deepEqual((await call('events/unsubscribe', { ...sub, delivery })).result, {})
  assert.equal((await read()).isError, true)
})

async function assertActivityStopped(t, f, ref) {
  const count = f.actions.length
  // Let any prior status lapse before checking that a read cannot restart it.
  t.mock.timers.tick(6000)
  await f.bridge.drain()
  const read = await f.tool('telegram_get_message', { ref })
  assert.equal(JSON.parse(read.content[0].text).reply, 'sent')
  t.mock.timers.tick(6000)
  await f.bridge.drain()
  assert.equal(f.actions.length, count)
}

test('photos stay private and compete with text for one reply slot', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  const f = await fixture(t)
  await f.call('events/subscribe', f.sub)
  await f.update({
    text: undefined,
    photo: [
      { file_id: 'sample', file_unique_id: 'stable', width: 16, height: 16 },
      { file_id: 'oversized', width: 2048, height: 2048 },
    ],
    caption: 'sample caption',
  })
  await f.bridge.drain()
  const { ref } = f.events[0].data
  const read = await f.tool('telegram_get_message', { ref })
  assert.equal(JSON.parse(read.content[0].text).text, 'sample caption')
  assert.equal(JSON.parse(read.content[0].text).attachment.previewOnly, true)
  assert.deepEqual(read.content[1], { type: 'image', mimeType: 'image/jpeg', data: jpeg })
  assert.doesNotMatch(JSON.stringify(read), /file_id|stable|refreshed|api\.telegram\.org/)
  const reply = (download_url) =>
    f.tool('telegram_reply_file', {
      ref,
      file: { download_url, file_id: 'sample' },
      caption: '**photo**',
    })
  assert.equal((await reply('https://files.oaiusercontent.com.example.org/sample')).isError, true)
  const result = await reply('https://files.oaiusercontent.com/sample')
  assert.equal(JSON.parse(result.content[0].text).state, 'sent')
  assert.equal(f.sent[0].get('photo').type, 'image/jpeg')
  assert.equal(JSON.parse(f.sent[0].get('reply_parameters')).message_id, 12)
  assert.equal(f.sent[0].get('chat_id'), '42')
  assert.deepEqual(f.actions, [
    { chat_id: 42, action: 'typing' },
    { chat_id: 42, action: 'upload_photo' },
  ])
  await assertActivityStopped(t, f, ref)
  assert.equal((await f.tool('telegram_reply', { ref, text: 'again' })).isError, true)
  f.bridge.db.exec('UPDATE inbox SET expires=0')
  assert.equal((await f.tool('telegram_get_message', { ref })).isError, true)
})

test('captionless photos return pixels and a failed typing request does not block the reply', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
  const f = await fixture(t)
  f.flags.failActivity = true
  await f.call('events/subscribe', f.sub)
  await f.update({
    message_id: 41,
    text: undefined,
    photo: [{ file_id: 'original', file_unique_id: 'stable' }],
  })
  await f.bridge.drain()
  const { ref } = f.events[0].data
  const read = await f.tool('telegram_get_message', { ref })
  assert.equal(JSON.parse(read.content[0].text).text, '')
  assert.deepEqual(read.content[1], { type: 'image', mimeType: 'image/jpeg', data: jpeg })
  await f.tool('telegram_reply', { ref, text: 'Blue' })
  assert.equal(f.sent[0].reply_parameters.message_id, 41)
  assert.deepEqual(f.actions, [{ chat_id: 42, action: 'typing' }])
  await assertActivityStopped(t, f, ref)
})

test('callback restrictions and webhook registration preserve an existing route', async (t) => {
  const { cfg } = await fixture(t)
  for (const ip of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '::ffff:127.0.0.1', 'fc00::1', '::1'])
    assert.equal(publicAddress(ip), false)
  for (const url of [
    'http://receiver.example.org',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://x@receiver.example.org/',
    'https://other.example.org/',
  ])
    assert.equal(validURL(url, 'https://receiver.example.org'), false)
  let target = 'https://other.example.org/',
    changes = 0
  const transport = async (url, opts) => {
    if (url.endsWith('/getWebhookInfo')) return Response.json({ ok: true, result: { url: target } })
    const body = JSON.parse(opts.body)
    assert.equal(body.drop_pending_updates, false)
    assert.equal(body.secret_token, cfg.secret)
    target = body.url
    changes++
    return Response.json({ ok: true, result: true })
  }
  await assert.rejects(register(cfg, transport))
  assert.equal(changes, 0)
  target = ''
  await register(cfg, transport)
  assert.equal(changes, 1)
  assert.equal(target, cfg.publicOrigin + '/telegram')
})
