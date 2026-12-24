import { DatabaseSync } from 'node:sqlite'
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { validURL, validSecret, publish } from './events.mjs'
import { incoming, readMessage, prepareFile, validateFile } from './media.mjs'
import { ChatActivity } from './activity.mjs'
import { format } from './format.mjs'

const day = 86400000
const positive = (n) => Number.isSafeInteger(n) && n > 0
const hash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const keys = (o, names) =>
  o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => names.includes(k))
const error = (code, message, data) => ({ error: { code, message, data } })

export class Bridge {
  constructor(config, { telegram = fetch, callback } = {}) {
    this.config = config
    this.telegram = telegram
    this.callback = callback
    this.api = 'https://api.telegram.org/bot' + config.token + '/'
    this.activity = new ChatActivity((action, signal) =>
      this.telegram(this.api + 'sendChatAction', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: config.owner, action }),
        redirect: 'error',
        signal,
      }),
    )
    this.db = new DatabaseSync(config.path)
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON')
    this.db.exec('CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT NOT NULL)')
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS inbox(ref TEXT PRIMARY KEY,update_id INTEGER UNIQUE,mid INTEGER UNIQUE,stamp INTEGER,expires INTEGER,body TEXT,due INTEGER,tries INTEGER DEFAULT 0,digest TEXT,state TEXT)',
    )
    // Never serve a previous installation's inbox after reconfiguring the owner.
    const binding = this.mac([
      config.issuer,
      config.subject,
      config.resource,
      config.owner,
      config.token.split(':')[0],
      config.callbackOrigin,
    ])
    this.db.prepare("INSERT OR IGNORE INTO settings VALUES('binding',?)").run(binding)
    if (this.db.prepare("SELECT v FROM settings WHERE k='binding'").get().v !== binding)
      throw Error('Use a fresh database for changed identity or key')
    this.cleanup()
  }
  mac(value) {
    return createHmac('sha256', this.config.key).update(JSON.stringify(value)).digest('hex')
  }
  seal(ref, value) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.config.key, iv)
    cipher.setAAD(Buffer.from(ref))
    return Buffer.concat([
      iv,
      cipher.update(JSON.stringify(value)),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64')
  }
  open(ref, encoded) {
    const data = Buffer.from(encoded, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', this.config.key, data.subarray(0, 12))
    decipher.setAAD(Buffer.from(ref))
    decipher.setAuthTag(data.subarray(-16))
    return JSON.parse(
      Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString(),
    )
  }
  active() {
    const row = this.db.prepare("SELECT v FROM settings WHERE k='subscription'").get()
    if (!row) return
    const sub = this.open('subscription', row.v)
    if (sub.expires <= Date.now()) {
      this.clear()
      return
    }
    return sub
  }
  clear() {
    this.activity.clear()
    this.db.exec(
      "BEGIN IMMEDIATE; UPDATE inbox SET body=NULL,due=NULL; DELETE FROM settings WHERE k='subscription'; COMMIT",
    )
  }
  cleanup() {
    this.db.prepare('DELETE FROM inbox WHERE expires<=?').run(Date.now())
    this.active()
  }
  async subscribe(method, p) {
    const d = p?.delivery
    if (
      p?.name !== 'message.created' ||
      !keys(p.arguments, []) ||
      p.cursor != null ||
      d?.mode !== 'webhook' ||
      (p.ttlMs != null && !positive(p.ttlMs))
    )
      return error(-32602, 'Invalid subscription')
    const reject = (reason) => error(-32015, 'CallbackEndpointError', { reason })
    if (!validURL(d.url, this.config.callbackOrigin)) return reject('invalid_url')
    const id = 'sub_' + hash([this.config.issuer, this.config.subject, d.url, p.name, {}])
    const current = this.active()
    if (method === 'events/unsubscribe') {
      if (current?.id === id) this.clear()
      return { result: {} }
    }
    if (!validSecret(d.secret)) return error(-32602, 'Invalid secret')
    if (current && current.id !== id) return error(-32002, 'Unsubscribe the current callback first')
    const sub = { id, url: d.url, secret: d.secret, revision: randomUUID() }
    try {
      if (!(await publish(sub, null, this.callback))) return reject('challenge_failed')
    } catch (e) {
      return reject(e.name === 'TimeoutError' ? 'timeout' : 'challenge_failed')
    }
    if (this.active()?.revision !== current?.revision) return error(-32002, 'Subscription changed')
    sub.expires = Date.now() + Math.min(p.ttlMs ?? 7 * day, 7 * day)
    this.db
      .prepare("INSERT OR REPLACE INTO settings VALUES('subscription',?)")
      .run(this.seal('subscription', sub))
    return {
      result: { id, refreshBefore: new Date(sub.expires).toISOString(), cursor: null, truncated: false },
    }
  }
  ingest(update) {
    const m = update?.message,
      now = Date.now()
    if (
      !keys(update, ['update_id', 'message']) ||
      !Number.isSafeInteger(update.update_id) ||
      update.update_id < 0 ||
      !positive(m?.message_id) ||
      !positive(m.date) ||
      m.date * 1000 <= now - day ||
      m.date * 1000 > now + 30000 ||
      m.chat?.type !== 'private' ||
      m.chat.id !== this.config.owner ||
      m.from?.id !== this.config.owner ||
      m.from.is_bot !== false ||
      m.via_bot ||
      m.sender_chat ||
      m.forward_origin ||
      m.forward_date ||
      m.forward_from ||
      m.is_automatic_forward ||
      m.business_connection_id
    )
      return 200
    const record = incoming(m)
    if (!record) return 200
    const sub = this.active()
    if (!sub) return 503
    const ref = randomUUID()
    const inserted = this.db
      .prepare(
        'INSERT OR IGNORE INTO inbox(ref,update_id,mid,stamp,expires,body,due) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        ref,
        update.update_id,
        m.message_id,
        m.date * 1000,
        m.date * 1000 + day,
        this.seal(ref, record),
        now,
      )
    if (inserted.changes) this.activity.start(ref, Math.min(sub.expires, m.date * 1000 + day))
    return 200
  }
  async drain() {
    this.cleanup()
    const sub = this.active()
    if (!sub) return
    const now = Date.now()
    const rows = this.db
      .prepare('SELECT ref,stamp,tries FROM inbox WHERE due<=? ORDER BY stamp,mid LIMIT 4')
      .all(now)
    await Promise.all(
      rows.map(async ({ ref, stamp, tries }) => {
        const next = now + Math.min(900000, 15000 * 2 ** tries)
        this.db.prepare('UPDATE inbox SET tries=tries+1,due=? WHERE ref=?').run(next, ref)
        const event = {
          eventId: 'evt_' + ref,
          name: 'message.created',
          timestamp: new Date(stamp).toISOString(),
          data: { ref },
          cursor: null,
        }
        try {
          if (await publish(sub, event, this.callback)) {
            this.db.prepare('UPDATE inbox SET due=NULL WHERE ref=?').run(ref)
            return
          }
        } catch {
          /* Retry this event ID after the lease expires. */
        }
        this.activity.stop(ref, 'pending')
      }),
    )
  }
  message(ref) {
    const sub = this.active()
    if (typeof ref !== 'string' || !sub) throw Error()
    const row = this.db
      .prepare('SELECT * FROM inbox WHERE ref=? AND body IS NOT NULL AND expires>?')
      .get(ref, Date.now())
    if (!row) throw Error()
    row.expires = Math.min(row.expires, sub.expires)
    return row
  }
  async tool(name, args) {
    if (name === 'telegram_status') {
      const sub = this.active()
      const res = await this.telegram(this.api + 'getWebhookInfo', {
        method: 'POST',
        signal: AbortSignal.timeout(6000),
        redirect: 'error',
      })
      const { ok, result } = await res.json()
      if (!ok) throw Error()
      return {
        subscribed: !!sub,
        refreshBefore: sub && new Date(sub.expires).toISOString(),
        webhook: result.url === this.config.publicOrigin + '/telegram',
        pending: this.db.prepare('SELECT count(*) n FROM inbox WHERE due IS NOT NULL').get().n,
      }
    }
    const { ref, text } = args
    const row = this.message(ref)
    if (name === 'telegram_get_message' && keys(args, ['ref'])) {
      const meta = { ref, received: new Date(row.stamp).toISOString(), reply: row.state ?? 'none' }
      if (!row.state) this.activity.start(ref, row.expires, 'reading')
      try {
        const blocks = await readMessage(
          this.open(ref, row.body),
          meta,
          this.telegram,
          this.config.token,
        )
        this.message(ref)
        return blocks
      } catch (err) {
        this.activity.stop(ref, 'reading')
        throw err
      }
    }
    const file = name === 'telegram_reply_file'
    if (
      !file &&
      (name !== 'telegram_reply' ||
        !keys(args, ['ref', 'text', 'format']) ||
        typeof text !== 'string' ||
        !text.trim() ||
        text.length > 4096 ||
        !['plain', 'markdown'].includes(args.format ?? 'markdown'))
    )
      throw Error()
    const digest = this.mac([ref, name, file ? validateFile(args) : [text, args.format ?? 'markdown']])
    function previous(row) {
      if (row.digest !== digest) throw Error()
      return { ref, state: row.state }
    }
    if (row.state) return previous(row)
    const chat_id = this.config.owner
    const reply_parameters = { message_id: row.mid, allow_sending_without_reply: false }
    let method = 'sendMessage',
      options
    if (file) {
      const upload = await prepareFile(args, this.telegram).catch((err) => {
        this.activity.stop(ref, 'pending', 'reading')
        throw err
      })
      method = upload.method
      upload.body.set('chat_id', String(chat_id))
      upload.body.set('reply_parameters', JSON.stringify(reply_parameters))
      options = { body: upload.body }
    } else {
      const rich = format(text, args.format)
      options = {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id,
          ...(rich.text.length > 4096 ? { text } : rich),
          reply_parameters,
          link_preview_options: { is_disabled: true },
        }),
      }
    }
    // Downloading a file may have yielded to another request. Claim the reply
    // slot in one durable statement before sending any bytes to Telegram.
    const current = this.message(ref)
    const claim = this.db
      .prepare(
        "UPDATE inbox SET digest=?,state='uncertain' WHERE ref=? AND state IS NULL AND body IS NOT NULL AND expires>?",
      )
      .run(digest, ref, Date.now())
    if (!claim.changes) return previous(this.message(ref))
    let state = 'uncertain'
    this.activity.sending(ref, current.expires, method)
    try {
      const res = await this.telegram(this.api + method, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(25000),
        ...options,
      })
      const receipt = await res.json()
      if (
        res.ok &&
        receipt.ok &&
        receipt.result?.chat?.id === chat_id &&
        positive(receipt.result.message_id)
      )
        state = 'sent'
      else if (res.status >= 400 && res.status < 500 && receipt.ok === false) state = 'rejected'
    } catch {
      /* A lost receipt may still mean a delivered message. */
    } finally {
      this.activity.stop(ref)
    }
    this.db.prepare('UPDATE inbox SET state=? WHERE ref=?').run(state, ref)
    return { ref, state }
  }
}
