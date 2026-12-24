import { timingSafeEqual } from 'node:crypto'

export function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a),
    y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function config(env) {
  const requireValue = (name, test) => {
    const value = env[name]
    if (!value || !test(value)) throw Error('Missing or invalid ' + name)
    return value
  }
  function https(value) {
    const u = URL.parse(value)
    return u?.protocol === 'https:' && !u.username && !u.password && !u.hash && !u.search
  }
  const origin = (v) => https(v) && new URL(v).origin === v
  const positive = (v) => /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v))
  const publicOrigin = requireValue('PUBLIC_ORIGIN', origin)
  const port = Number(env.PORT || 3000)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid PORT')
  const secret = requireValue('WEBHOOK_SECRET', (v) => /^[\w-]{32,256}$/.test(v))
  const key = requireValue(
    'DATA_KEY',
    (v) => /^[a-f0-9]{64}$/i.test(v) && v.toLowerCase() !== secret.toLowerCase(),
  )
  return {
    port,
    publicOrigin,
    resource: publicOrigin + '/mcp',
    issuer: requireValue('OAUTH_ISSUER', https),
    jwks: new URL(requireValue('OAUTH_JWKS_URI', https)),
    subject: requireValue('OAUTH_SUBJECT', (v) => !!v.trim()),
    owner: Number(requireValue('TELEGRAM_OWNER_ID', positive)),
    token: requireValue('TELEGRAM_BOT_TOKEN', (v) => /^[1-9]\d+:[a-zA-Z0-9_-]{24,}$/.test(v)),
    callbackOrigin: env.CALLBACK_ORIGIN ? requireValue('CALLBACK_ORIGIN', origin) : undefined,
    secret,
    key: Buffer.from(key, 'hex'),
    path: env.DB_PATH || './data/bridge.sqlite',
  }
}
