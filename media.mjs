import { format } from './format.mjs'

const MiB = 1024 * 1024,
  inlineLimit = 3 * MiB,
  uploadLimit = 16 * MiB
const cleanName = (name) =>
  typeof name === 'string'
    ? name
        .replace(/[^\p{L}\p{N} _.-]/gu, '_')
        .replace(/^[. ]+/, '')
        .slice(-100)
    : ''
const idOK = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(id)
const mimeOf = (m) =>
  typeof m === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(m) ? m.toLowerCase() : 'application/octet-stream'
const inputKinds = ['animation', 'video', 'video_note', 'voice', 'audio', 'sticker', 'document']

function fileInfo(file, kind) {
  if (!idOK(file?.file_id)) return
  const size = Number.isSafeInteger(file.file_size) ? file.file_size : undefined
  const mimeType = kind === 'photo' ? 'image/jpeg' : mimeOf(file.mime_type)
  return {
    id: file.file_id,
    uniqueId: idOK(file.file_unique_id) ? file.file_unique_id : undefined,
    kind,
    size,
    mimeType,
    name: cleanName(file.file_name) || undefined,
    width: file.width,
    height: file.height,
    duration: file.duration,
    emoji: file.emoji,
  }
}
// Keep Telegram file handles only in the encrypted record.
// Incoming reply chains, filenames, URLs and captions never enter event data.
export function incoming(m) {
  const kind = inputKinds.find((k) => m[k])
  const photo = Array.isArray(m.photo)
    ? m.photo.filter((p) => idOK(p?.file_id)).sort((a, b) => b.width * b.height - a.width * a.height)
    : []
  let file
  if (photo.length) {
    const choices = photo.filter((p) => !p.file_size || p.file_size <= inlineLimit)
    file = fileInfo(choices[0] ?? photo.at(-1), 'photo')
    if (choices[1]) file.preview = fileInfo(choices[1], 'photo')
  } else if (kind) {
    file = fileInfo(m[kind], kind)
    const preview = fileInfo(m[kind].thumbnail, 'photo')
    if (file && preview) file.preview = preview
  }
  const text = m.text ?? m.caption ?? ''
  if (typeof text !== 'string' || text.length > 8192 || (!file && !text.trim())) return
  const raw = m.text ? m.entities : m.caption_entities
  const entities = Array.isArray(raw)
    ? raw
        .slice(0, 100)
        .map(({ type, offset, length, url, language }) => ({ type, offset, length, url, language }))
    : undefined
  return { text, entities, file }
}
async function readBytes(res, limit) {
  if (!res.ok || !res.body || Number(res.headers.get('content-length')) > limit) {
    await res.body?.cancel()
    throw Error()
  }
  const chunks = [],
    reader = res.body.getReader()
  let n = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    n += value.length
    if (n > limit) {
      await reader.cancel()
      throw Error()
    }
    chunks.push(value)
  }
  if (!n) throw Error()
  const out = new Uint8Array(n)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}
const magic = (data, s, at = 0) => Array.from(s).every((ch, i) => data[at + i] === ch.charCodeAt(0))
function detect(data) {
  if (magic(data, '\x89PNG\r\n\x1a\n')) return 'image/png'
  if (magic(data, '\xff\xd8\xff')) return 'image/jpeg'
  if (magic(data, 'GIF89a') || magic(data, 'GIF87a')) return 'image/gif'
  if (magic(data, 'RIFF') && magic(data, 'WEBP', 8)) return 'image/webp'
  if (magic(data, 'RIFF') && magic(data, 'WAVE', 8)) return 'audio/wav'
  if (magic(data, 'OggS')) return 'audio/ogg'
  if (magic(data, 'ID3') || (data[0] === 255 && (data[1] & 224) === 224)) return 'audio/mpeg'
  if (magic(data, 'ftyp', 4)) {
    if (magic(data, 'M4A', 8)) return 'audio/mp4'
    if (['isom', 'mp41', 'mp42', 'avc1', 'iso2', 'iso5', 'iso6'].some((brand) => magic(data, brand, 8)))
      return 'video/mp4'
  }
  if (magic(data, '%PDF-')) return 'application/pdf'
}
const base64 = (bytes) => Buffer.from(bytes).toString('base64')
async function getBytes(post, token, file) {
  if (file.size > inlineLimit) throw Error()
  const res = await post('https://api.telegram.org/bot' + token + '/getFile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: file.id }),
    redirect: 'manual',
    signal: AbortSignal.timeout(4500),
  })
  const metadata = JSON.parse(new TextDecoder().decode(await readBytes(res, 16384)))
  const path = metadata.result?.file_path
  if (
    !metadata.ok ||
    (file.uniqueId
      ? metadata.result.file_unique_id !== file.uniqueId
      : metadata.result.file_id !== file.id) ||
    metadata.result.file_size > inlineLimit ||
    typeof path !== 'string' ||
    !/^([A-Za-z0-9_-]+\/)+[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(path)
  )
    throw Error()
  const download = await post('https://api.telegram.org/file/bot' + token + '/' + path, {
    redirect: 'manual',
    signal: AbortSignal.timeout(6500),
  })
  return readBytes(download, inlineLimit)
}
export async function readMessage(record, meta, post, token) {
  const { text, file, entities } = typeof record === 'string' ? { text: record } : record
  const result = { ...meta, text, entities }
  const blocks = []
  if (file) {
    const { id, uniqueId, preview, ...publicInfo } = file
    result.attachment = publicInfo
    const thumbnail =
      preview &&
      (['video', 'video_note', 'animation'].includes(file.kind) ||
        file.size > inlineLimit ||
        (file.kind === 'sticker' && file.mimeType !== 'image/webp'))
    try {
      let data
      const started = Date.now()
      try {
        data = await getBytes(post, token, thumbnail ? preview : file)
        if (file.kind === 'photo' && !detect(data)?.startsWith('image/')) throw Error()
      } catch (error) {
        // Telegram may only disclose the original's size when we fetch it.
        if (file.kind !== 'photo' || !preview || thumbnail || Date.now() - started > 4500) throw error
        data = await getBytes(post, token, preview)
        publicInfo.previewOnly = true
        publicInfo.width = preview.width
        publicInfo.height = preview.height
        publicInfo.size = data.length
      }
      const mimeType = detect(data)
      if (thumbnail) publicInfo.previewOnly = true
      if (mimeType?.startsWith('image/')) {
        publicInfo.imageIncluded = true
        blocks.push({ type: 'image', mimeType, data: base64(data) })
      } else if (file.kind === 'photo') publicInfo.unavailable = true
      else if (mimeType?.startsWith('audio/'))
        blocks.push({ type: 'audio', mimeType, data: base64(data) })
      else if (
        file.kind === 'document' &&
        data.length <= 65536 &&
        (/^text\//.test(file.mimeType) ||
          file.mimeType === 'application/json' ||
          /\.(txt|md|csv|json)$/i.test(file.name || ''))
      ) {
        publicInfo.content = new TextDecoder('utf-8', { fatal: true }).decode(data)
      } else if (file.kind === 'document' || mimeType === 'video/mp4') {
        blocks.push({
          type: 'resource',
          resource: {
            uri: 'telegram-attachment://private/' + meta.ref,
            mimeType: mimeType || 'application/octet-stream',
            blob: base64(data),
          },
        })
      } else publicInfo.unavailable = true
    } catch {
      publicInfo.unavailable = true
    }
  }
  return [{ type: 'text', text: JSON.stringify(result) }, ...blocks]
}
export function validateFile(args) {
  const { file, caption = '', as = 'auto', format: mode = 'markdown' } = args
  if (
    !file ||
    typeof file !== 'object' ||
    Array.isArray(file) ||
    Object.keys(args).some((k) => !['file', 'ref', 'caption', 'as', 'format'].includes(k)) ||
    Object.keys(file).some((k) => !['file_id', 'download_url', 'mime_type', 'file_name'].includes(k)) ||
    (file.file_name != null && typeof file.file_name !== 'string') ||
    (file.mime_type != null && typeof file.mime_type !== 'string') ||
    !idOK(file.file_id) ||
    typeof file.download_url !== 'string' ||
    file.download_url.length > 8192 ||
    typeof caption !== 'string' ||
    caption.length > 1024 ||
    !['markdown', 'plain'].includes(mode) ||
    !['auto', 'document', 'voice'].includes(as)
  )
    throw Error()
  const url = new URL(file.download_url)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !/^(?:[a-z0-9-]+\.)+oaiusercontent\.com$/.test(url.hostname) ||
    url.pathname === '/'
  )
    throw Error()
  return JSON.stringify([file.file_id, caption, as, mode])
}
const methods = {
  'image/jpeg': ['Photo', 'photo', 'jpg'],
  'image/png': ['Photo', 'photo', 'png'],
  'image/gif': ['Animation', 'animation', 'gif'],
  'video/mp4': ['Video', 'video', 'mp4'],
  'audio/mpeg': ['Audio', 'audio', 'mp3'],
  'audio/mp4': ['Audio', 'audio', 'm4a'],
}
export async function prepareFile(args, post) {
  validateFile(args)
  const { file, caption = '', as = 'auto' } = args
  const res = await post(file.download_url, {
    redirect: 'manual',
    credentials: 'omit',
    signal: AbortSignal.timeout(12000),
  })
  if (/^text\/html\b/i.test(res.headers.get('content-type') || '') && file.mime_type !== 'text/html') {
    await res.body?.cancel()
    throw Error()
  }
  const data = await readBytes(res, uploadLimit)
  const type = detect(data)
  let method = Object.hasOwn(methods, type) ? methods[type] : null
  if (as === 'voice') {
    if (!['audio/ogg', 'audio/mpeg', 'audio/mp4'].includes(type)) throw Error()
    method = ['Voice', 'voice', method?.[2] ?? 'ogg']
  }
  if (as === 'document' || (method?.[0] === 'Photo' && data.length > 10000000)) method = null
  const [suffix, field, ext] = method || [
    'Document',
    'document',
    methods[type]?.[2] ??
      ({ 'application/pdf': 'pdf', 'image/webp': 'webp', 'audio/wav': 'wav', 'audio/ogg': 'ogg' }[
        type
      ] ||
        'bin'),
  ]
  const name = cleanName(file.file_name) || 'attachment.' + ext
  const body = new FormData()
  body.append(field, new Blob([data], { type: type || 'application/octet-stream' }), name)
  if (caption) {
    const rich = format(caption, args.format)
    if (rich.text.length > 1024) throw Error()
    body.append('caption', rich.text)
    if (rich.entities) body.append('caption_entities', JSON.stringify(rich.entities))
  }
  return { method: 'send' + suffix, body }
}
