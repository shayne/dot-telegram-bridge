// Telegram has one short-lived status for the chat, even when several
// messages are being processed. Keep it ephemeral and independent of delivery.
const uploads = {
  sendPhoto: 'upload_photo',
  sendVideo: 'upload_video',
  sendAnimation: 'upload_video',
  sendVoice: 'upload_voice',
  sendAudio: 'upload_document',
  sendDocument: 'upload_document',
}

export class ChatActivity {
  jobs = new Map()
  retryAt = 0

  constructor(post) {
    this.post = post
  }
  start(ref, expires, phase = 'pending') {
    const current = this.jobs.get(ref)
    if (current && current.phase !== 'pending') return
    const duration = phase === 'pending' ? 45000 : 120000
    this.jobs.set(ref, { phase, action: 'typing', until: Math.min(expires, Date.now() + duration) })
    this.refresh()
  }
  sending(ref, expires, method) {
    this.jobs.set(ref, {
      phase: 'sending',
      action: uploads[method] ?? 'typing',
      until: Math.min(expires, Date.now() + 25000),
    })
    this.refresh()
  }
  stop(ref, ...phases) {
    if (phases.length && !phases.includes(this.jobs.get(ref)?.phase)) return
    // A delivered message clears Telegram's status for the whole chat.
    if (this.jobs.delete(ref)) this.refresh(!phases.length)
  }
  clear() {
    this.jobs.clear()
    this.refresh()
  }
  refresh(force = false) {
    const now = Date.now()
    let action,
      next = Infinity
    for (const [ref, job] of this.jobs) {
      if (job.until <= now) {
        this.jobs.delete(ref)
        continue
      }
      if (!action || job.action !== 'typing') action = job.action
      next = Math.min(next, job.until)
    }
    clearTimeout(this.timer)
    if (action !== this.action || force) {
      this.request?.abort()
      this.action = action
      this.renewAt = 0
    }
    if (!action) return
    if (now >= Math.max(this.renewAt, this.retryAt)) {
      this.renewAt = now + 4000
      this.request = new AbortController()
      void this.pulse(action, this.request.signal)
    }
    const wake = Math.min(next, Math.max(this.renewAt, this.retryAt))
    this.timer = setTimeout(() => this.refresh(), wake - now)
    this.timer.unref()
  }
  async pulse(action, signal) {
    try {
      const res = await this.post(action, AbortSignal.any([signal, AbortSignal.timeout(1500)]))
      if (res.status === 429) {
        const seconds = (await res.json()).parameters?.retry_after
        if (Number.isSafeInteger(seconds) && seconds > 0)
          this.retryAt = Math.max(this.retryAt, Date.now() + seconds * 1000)
      } else await res.body?.cancel()
    } catch {
      // Activity is best effort. Never delay a reply or retry its contents.
    }
  }
}
