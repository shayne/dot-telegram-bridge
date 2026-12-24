import { config } from './config.mjs'

// Keep the Telegram token out of shell arguments and errors.
export async function register(cfg, transport = fetch) {
  const request = async (method, body = {}) => {
    const response = await transport('https://api.telegram.org/bot' + cfg.token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    })
    const data = await response.json()
    if (!response.ok || !data.ok) throw Error()
    return data.result
  }
  const url = cfg.publicOrigin + '/telegram'
  const current = await request('getWebhookInfo')
  if (current.url !== '' && current.url !== url) throw Error()
  await request('setWebhook', {
    url,
    secret_token: cfg.secret,
    allowed_updates: ['message'],
    drop_pending_updates: false,
  })
  if ((await request('getWebhookInfo')).url !== url) throw Error()
}

if (import.meta.main) {
  const cfg = config(process.env)
  try {
    await register(cfg)
    console.log('Telegram webhook registered.')
  } catch {
    console.error(
      'Could not verify registration. Check the bot token and existing webhook. A different route will not be overwritten.',
    )
    process.exitCode = 1
  }
}
