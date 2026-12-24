import test from 'node:test'
import assert from 'node:assert/strict'
import { ChatActivity } from '../activity.mjs'

test('one chat status renews, prioritizes uploads and resumes for outstanding work', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const actions = []
  const chat = new ChatActivity(async (action) => {
    actions.push(action)
    return new Response()
  })
  chat.start('a', Infinity)
  chat.start('b', Infinity)
  t.mock.timers.tick(4000)
  assert.deepEqual(actions, ['typing', 'typing'])
  chat.sending('a', Infinity, 'sendVideo')
  chat.start('b', Infinity, 'reading')
  assert.equal(actions.at(-1), 'upload_video')
  chat.stop('a')
  assert.equal(actions.at(-1), 'typing')
  t.mock.timers.tick(120000)
  const count = actions.length
  t.mock.timers.tick(4000)
  assert.equal(actions.length, count)
  assert.equal(count, 4)
})

test('media uses Telegram upload actions and revocation cancels outstanding work', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const actions = []
  const chat = new ChatActivity(async (action, signal) => {
    actions.push({ action, signal })
    return new Response()
  })
  for (const method of ['sendAnimation', 'sendVoice', 'sendAudio', 'sendDocument']) {
    chat.sending('file', Infinity, method)
    chat.clear()
  }
  t.mock.timers.tick(4000)
  assert.deepEqual(
    actions.map((x) => x.action),
    ['upload_video', 'upload_voice', 'upload_document', 'upload_document'],
  )
  assert.ok(actions.every((x) => x.signal.aborted))
})

test('a Telegram rate limit covers action changes as well as renewals', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const actions = []
  const chat = new ChatActivity(async (action) => {
    actions.push(action)
    return Response.json({ parameters: { retry_after: 10 } }, { status: 429 })
  })
  chat.start('a', Infinity)
  await new Promise((resolve) => setImmediate(resolve))
  chat.sending('a', Infinity, 'sendPhoto')
  t.mock.timers.tick(9000)
  assert.deepEqual(actions, ['typing'])
  t.mock.timers.tick(1000)
  assert.deepEqual(actions, ['typing', 'upload_photo'])
  chat.clear()
})
