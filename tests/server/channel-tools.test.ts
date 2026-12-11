import { Buffer } from 'node:buffer'
import { Writable } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeFirestore } from '../helpers/fake-firestore'

// The channel and media tools, driven through the real /mcp route: who gets
// in, where a post goes (only to the configured channel), the hourly limit,
// the publication log, and that no secret leaves the server. Telegram,
// Discord, Firestore and Cloud Storage are all fakes.

const BOT_TOKEN = '7000000001:AAHsecretBotTokenValue_xyz'
const WEBHOOK = 'https://discord.com/api/webhooks/1234567890/webhookSECRETtoken_abc-123'
const CHANNEL = '@xploitgames'

let fake = createFakeFirestore()

interface StoredObject { bytes: Buffer, meta: Record<string, any>, metageneration: number }

const mocks = vi.hoisted(() => ({
  hasAccess: true,
  headers: {} as Record<string, string>,
  body: undefined as unknown,
  status: 200,
  config: {} as Record<string, unknown>,
  telegram: [] as Array<{ method: string, url: string, body: any }>,
  discord: [] as Array<{ url: string, body: any }>,
  telegramReply: null as null | ((method: string) => Response | Promise<Response>),
  discordReply: null as null | (() => Response | Promise<Response>),
  remote: new Map<string, () => Response>(),
  objects: new Map<string, any>(),
  sessions: [] as Array<{ name: string, opts: any }>,
  rateLimited: false,
}))

function fakeFile(name: string) {
  const get = (): StoredObject => mocks.objects.get(name)
  return {
    name,
    async save(bytes: Buffer, opts: any) {
      mocks.objects.set(name, { bytes: Buffer.from(bytes), meta: opts.metadata, metageneration: 1 })
    },
    createWriteStream(opts: any) {
      const chunks: Buffer[] = []
      return new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk))
          cb()
        },
        final(cb) {
          mocks.objects.set(name, { bytes: Buffer.concat(chunks), meta: opts.metadata, metageneration: 1 })
          cb()
        },
      })
    },
    async createResumableUpload(opts: any) {
      mocks.sessions.push({ name, opts })
      return [`https://storage.googleapis.com/upload/storage/v1/b/test-bucket/o?uploadType=resumable&name=${encodeURIComponent(name)}&upload_id=sess`]
    },
    async getMetadata() {
      const o = get()
      if (!o)
        throw Object.assign(new Error('No such object'), { code: 404 })
      return [{ ...o.meta, size: String(o.bytes.length), metageneration: o.metageneration }]
    },
    async download(opts: { start: number, end: number }) {
      return [get().bytes.subarray(opts.start, opts.end + 1)]
    },
    async setMetadata(meta: any, opts: any) {
      const o = get()
      if (opts?.ifMetagenerationMatch !== undefined && opts.ifMetagenerationMatch !== o.metageneration)
        throw Object.assign(new Error('Precondition failed'), { code: 412 })
      o.meta = { ...o.meta, metadata: { ...o.meta.metadata, ...meta.metadata } }
      o.metageneration++
    },
    async delete() {
      mocks.objects.delete(name)
    },
  }
}
const fakeBucket = { name: 'test-bucket', file: fakeFile }

vi.mock('~~/server/utils/firebase-admin', () => ({ getDb: () => fake.db, getAdminApp: vi.fn() }))
vi.mock('~~/server/utils/report-error', () => ({ reportServerEvent: vi.fn(), reportServerError: vi.fn() }))
vi.mock('~~/server/utils/rate-limit', () => ({
  assertRateLimit: vi.fn(async () => {
    if (mocks.rateLimited)
      throw new Error('Too many requests')
  }),
}))
vi.mock('~~/server/utils/access', () => ({ hasToolAccess: vi.fn(async () => mocks.hasAccess), canUseMcp: () => true }))
vi.mock('~~/server/utils/mcp/http', () => ({ applyMcpCors: () => false }))
vi.mock('~~/server/utils/mcp/oauth-store', () => ({
  siteOrigin: () => 'https://ravy.pro',
  resolveAccessToken: vi.fn(async (t: string) => (t === 'good' ? { clientId: 'c', email: 'owner@example.com', uid: 'u1', resource: 'https://ravy.pro/mcp' } : null)),
}))
vi.mock('~~/server/utils/blog-store', () => ({ listMeta: vi.fn(async () => []), getPost: vi.fn(async () => null), savePost: vi.fn() }))
vi.mock('~~/server/utils/blog-media', () => ({ putMedia: vi.fn(), getMediaBucket: () => fakeBucket }))
vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }))

const JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(60, 7)])
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(100, 1)])
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>'.padEnd(64, ' '))

const event = { method: 'POST' } as never

async function rpc(method: string, params?: Record<string, unknown>) {
  mocks.body = { jsonrpc: '2.0', id: 1, method, params }
  const { default: handler } = await import('~~/server/routes/mcp')
  return handler(event) as Promise<{ result?: any, error?: any } | null>
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = await rpc('tools/call', { name, arguments: args })
  return res?.result as { content: { text: string }[], structuredContent?: any, isError?: boolean }
}

async function logged(): Promise<unknown[][]> {
  const { reportServerEvent } = await import('~~/server/utils/report-error')
  return vi.mocked(reportServerEvent).mock.calls
}

/** Nothing the server returned or logged may contain a secret. */
async function expectNoSecrets(...values: unknown[]) {
  const text = JSON.stringify([...values, await logged(), [...fake.docs.values()]])
  expect(text).not.toContain(BOT_TOKEN)
  expect(text).not.toContain('AAHsecretBotTokenValue')
  expect(text).not.toContain('webhookSECRETtoken')
}

const slots = (channel: string) => (fake.docs.get(`channel_publish_limits/${channel}`)?.slots as number[] | undefined) ?? []
const publicObjects = () => [...mocks.objects.keys()].filter(k => k.startsWith('public-media/'))

beforeEach(async () => {
  fake = createFakeFirestore()
  mocks.hasAccess = true
  mocks.headers = { authorization: 'Bearer good' }
  mocks.status = 200
  mocks.config = { telegramBotToken: BOT_TOKEN, telegramChannelId: CHANNEL, telegramChatId: '478051581', discordWebhookUrl: WEBHOOK }
  mocks.telegram = []
  mocks.discord = []
  mocks.telegramReply = null
  mocks.discordReply = null
  mocks.remote = new Map()
  mocks.objects = new Map()
  mocks.sessions = []
  mocks.rateLimited = false
  vi.mocked((await import('~~/server/utils/report-error')).reportServerEvent).mockClear()

  vi.stubGlobal('getRequestHeader', (_e: unknown, name: string) => mocks.headers[name.toLowerCase()])
  vi.stubGlobal('readBody', async () => mocks.body)
  vi.stubGlobal('setResponseStatus', (_e: unknown, code: number) => {
    mocks.status = code
  })
  vi.stubGlobal('setHeader', () => {})
  vi.stubGlobal('useRuntimeConfig', () => mocks.config)
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://api.telegram.org/')) {
      const method = url.split('/').pop()!
      mocks.telegram.push({ method, url, body: JSON.parse(String(init?.body)) })
      if (mocks.telegramReply)
        return mocks.telegramReply(method)
      return Response.json({ ok: true, result: { message_id: 4242, chat: { id: -1001777, username: 'xploitgames' } } })
    }
    if (url.startsWith('https://discord.com/api/webhooks/')) {
      mocks.discord.push({ url, body: JSON.parse(String(init?.body)) })
      if (mocks.discordReply)
        return mocks.discordReply()
      return Response.json({ id: '1310000000000000001', channel_id: '1200000000000000002' })
    }
    const remote = mocks.remote.get(url)
    return remote ? remote() : new Response('not found', { status: 404 })
  }))
})

describe('access', () => {
  it('needs the same OAuth token as the blog tools', async () => {
    mocks.headers = {}
    await rpc('tools/call', { name: 'send_telegram_message', arguments: { text: 'hi' } })
    expect(mocks.status).toBe(401)
    expect(mocks.telegram).toHaveLength(0)
  })

  it('needs the studio grant', async () => {
    mocks.hasAccess = false
    await rpc('tools/call', { name: 'send_discord_message', arguments: { content: 'hi' } })
    expect(mocks.status).toBe(403)
    expect(mocks.discord).toHaveLength(0)
  })

  it('lists the tools, none of which takes a destination', async () => {
    const res = await rpc('tools/list')
    const tools = res!.result.tools as Array<{ name: string, inputSchema: { properties: Record<string, unknown>, additionalProperties: boolean } }>
    const ours = tools.filter(t => ['send_telegram_message', 'send_discord_message', 'upload_media', 'start_media_upload', 'finish_media_upload'].includes(t.name))
    expect(ours).toHaveLength(5)
    for (const tool of ours) {
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(Object.keys(tool.inputSchema.properties).some(k => /chat|webhook|token|channel/i.test(k)), tool.name).toBe(false)
    }
  })
})

describe('send_telegram_message', () => {
  it('posts to the configured channel and returns the message id and link', async () => {
    const result = await callTool('send_telegram_message', { text: '**Patch 1.2** is live' })
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({ message_id: 4242, url: 'https://t.me/xploitgames/4242', remaining_this_hour: 9 })
    expect(mocks.telegram).toHaveLength(1)
    expect(mocks.telegram[0]!.method).toBe('sendMessage')
    expect(mocks.telegram[0]!.body).toMatchObject({ chat_id: CHANNEL, text: '<b>Patch 1.2</b> is live', parse_mode: 'HTML' })
    await expectNoSecrets(result)
  })

  it('refuses an argument that tries to pick the chat', async () => {
    const result = await callTool('send_telegram_message', { text: 'hi', chat_id: '@not-mine' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('chat_id')
    expect(mocks.telegram).toHaveLength(0)
  })

  it('sends a photo or a video with the text as caption', async () => {
    await callTool('send_telegram_message', { text: 'Cover', image_url: 'https://cdn.example/a.jpg' })
    await callTool('send_telegram_message', { text: 'Trailer', video_url: 'https://cdn.example/a.mp4' })
    expect(mocks.telegram.map(c => c.method)).toEqual(['sendPhoto', 'sendVideo'])
    expect(mocks.telegram[0]!.body).toMatchObject({ chat_id: CHANNEL, photo: 'https://cdn.example/a.jpg', caption: 'Cover' })
    expect(mocks.telegram[1]!.body).toMatchObject({ chat_id: CHANNEL, video: 'https://cdn.example/a.mp4', caption: 'Trailer' })
  })

  it('names the missing env vars when Telegram is not configured', async () => {
    mocks.config = { ...mocks.config, telegramBotToken: '', telegramChannelId: '' }
    const result = await callTool('send_telegram_message', { text: 'hi' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('NUXT_TELEGRAM_BOT_TOKEN and NUXT_TELEGRAM_CHANNEL_ID')
    expect(mocks.telegram).toHaveLength(0)
  })

  it('reports Telegram\'s reason and gives the slot back', async () => {
    mocks.telegramReply = () => Response.json({ ok: false, error_code: 400, description: 'Bad Request: message caption is too long' }, { status: 400 })
    const result = await callTool('send_telegram_message', { text: 'hi', image_url: 'https://cdn.example/a.jpg' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('message caption is too long')
    expect(slots('telegram')).toEqual([])
    expect(fake.docs.has('channel_publications/telegram-4242')).toBe(false)
  })

  it('never echoes the token when Telegram refuses it', async () => {
    mocks.telegramReply = () => Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 })
    const result = await callTool('send_telegram_message', { text: 'hi' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('NUXT_TELEGRAM_BOT_TOKEN')
    await expectNoSecrets(result)
  })

  // A network error message can carry the request URL, and the token is in it.
  it('redacts the token from a network error and keeps the slot (the post may be out)', async () => {
    mocks.telegramReply = () => {
      throw new Error(`request to https://api.telegram.org/bot${BOT_TOKEN}/sendMessage failed, reason: socket hang up`)
    }
    const result = await callTool('send_telegram_message', { text: 'hi' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/check the channel/)
    expect(slots('telegram')).toHaveLength(1)
    const details = JSON.stringify(await logged())
    expect(details).toContain('[redacted]')
    await expectNoSecrets(result)
  })

  it('logs every post: time, channel, first 100 characters, message id', async () => {
    const text = `${'A'.repeat(100)}${'B'.repeat(50)}`
    await callTool('send_telegram_message', { text })
    const entry = fake.docs.get('channel_publications/telegram-4242')
    expect(entry).toMatchObject({ channel: 'telegram', text: 'A'.repeat(100), resultId: '4242', url: 'https://t.me/xploitgames/4242' })
    expect(Date.parse(String(entry!.at))).not.toBeNaN()
    const info = (await logged()).find(c => c[0] === 'INFO' && c[1] === 'Channel post published')
    expect(info?.[2]).toMatchObject({ channel: 'telegram', text: 'A'.repeat(100), resultId: '4242' })
  })

  it('allows 10 posts per hour per channel', async () => {
    for (let i = 0; i < 10; i++)
      expect((await callTool('send_telegram_message', { text: `post ${i}` })).isError).toBeUndefined()
    const eleventh = await callTool('send_telegram_message', { text: 'one too many' })
    expect(eleventh.isError).toBe(true)
    expect(eleventh.content[0]!.text).toMatch(/limit of 10 posts per hour/)
    expect(mocks.telegram).toHaveLength(10)

    // Discord has its own budget.
    expect((await callTool('send_discord_message', { content: 'still fine' })).isError).toBeUndefined()
  })

  it('posts nothing when the limit cannot be checked', async () => {
    fake.state.failing = true
    const result = await callTool('send_telegram_message', { text: 'hi' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('Nothing was posted')
    expect(mocks.telegram).toHaveLength(0)
  })
})

describe('send_discord_message', () => {
  it('posts through the configured webhook and returns the message id', async () => {
    const result = await callTool('send_discord_message', {
      content: '@everyone patch notes',
      image_url: 'https://cdn.example/a.png',
      embed_title: 'Patch 1.2',
      embed_url: 'https://ravy.pro/blogs/patch',
    })
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({ id: '1310000000000000001', channel_id: '1200000000000000002' })
    expect(mocks.discord[0]!.url).toBe(`${WEBHOOK}?wait=true`)
    expect(mocks.discord[0]!.body).toEqual({
      content: '@everyone patch notes',
      allowed_mentions: { parse: [] },
      embeds: [{ title: 'Patch 1.2', url: 'https://ravy.pro/blogs/patch', image: { url: 'https://cdn.example/a.png' } }],
    })
    expect(fake.docs.get('channel_publications/discord-1310000000000000001')).toMatchObject({ channel: 'discord', text: '@everyone patch notes', resultId: '1310000000000000001' })
    await expectNoSecrets(result)
  })

  it('refuses an argument that tries to pick the webhook', async () => {
    const result = await callTool('send_discord_message', { content: 'hi', webhook_url: 'https://discord.com/api/webhooks/1/x' })
    expect(result.isError).toBe(true)
    expect(mocks.discord).toHaveLength(0)
  })

  it('explains a missing or malformed webhook without echoing it', async () => {
    mocks.config = { ...mocks.config, discordWebhookUrl: '' }
    const missing = await callTool('send_discord_message', { content: 'hi' })
    expect(missing.content[0]!.text).toContain('NUXT_DISCORD_WEBHOOK_URL')

    mocks.config = { ...mocks.config, discordWebhookUrl: 'https://evil.example/api/webhooks/1/webhookSECRETtoken_abc-123' }
    const malformed = await callTool('send_discord_message', { content: 'hi' })
    expect(malformed.isError).toBe(true)
    expect(mocks.discord).toHaveLength(0)
    await expectNoSecrets(missing, malformed)
  })

  it('reports a deleted webhook as a config problem and gives the slot back', async () => {
    mocks.discordReply = () => Response.json({ message: 'Unknown Webhook', code: 10015 }, { status: 404 })
    const result = await callTool('send_discord_message', { content: 'hi' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('NUXT_DISCORD_WEBHOOK_URL')
    expect(slots('discord')).toEqual([])
    await expectNoSecrets(result)
  })
})

describe('upload_media', () => {
  it('stores base64 bytes as they are and returns a direct public link', async () => {
    const result = await callTool('upload_media', { data_base64: JPEG.toString('base64') })
    expect(result.isError).toBeUndefined()
    const [name] = publicObjects()
    expect(name).toMatch(/^public-media\/[\w-]{21}\.jpg$/)
    const stored = mocks.objects.get(name!)
    expect(stored.bytes.equals(JPEG)).toBe(true)
    expect(stored.meta.contentType).toBe('image/jpeg')
    const token = stored.meta.metadata.firebaseStorageDownloadTokens
    expect(result.structuredContent).toMatchObject({
      url: `https://firebasestorage.googleapis.com/v0/b/test-bucket/o/${encodeURIComponent(name!)}?alt=media&token=${token}`,
      content_type: 'image/jpeg',
      bytes: JPEG.length,
    })
  })

  it('gives every file a fresh random name', async () => {
    await callTool('upload_media', { data_base64: JPEG.toString('base64') })
    await callTool('upload_media', { data_base64: JPEG.toString('base64') })
    expect(new Set(publicObjects()).size).toBe(2)
  })

  it('refuses anything but an image or an MP4', async () => {
    for (const bytes of [HTML, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  '), Buffer.alloc(40)])]) {
      const result = await callTool('upload_media', { data_base64: bytes.toString('base64') })
      expect(result.isError).toBe(true)
    }
    expect(publicObjects()).toHaveLength(0)
  })

  it('streams a remote MP4 into storage', async () => {
    mocks.remote.set('https://cdn.example/clip.mp4', () => new Response(MP4, { headers: { 'content-type': 'video/mp4' } }))
    const result = await callTool('upload_media', { url: 'https://cdn.example/clip.mp4' })
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({ content_type: 'video/mp4', bytes: MP4.length })
    const [name] = publicObjects()
    expect(name).toMatch(/\.mp4$/)
    expect(mocks.objects.get(name!).bytes.equals(MP4)).toBe(true)
  })

  it('refuses a remote file that declares more than 200 MB', async () => {
    mocks.remote.set('https://cdn.example/huge.mp4', () => new Response(MP4, { headers: { 'content-length': String(201 * 1024 * 1024) } }))
    const result = await callTool('upload_media', { url: 'https://cdn.example/huge.mp4' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('200 MB')
    expect(publicObjects()).toHaveLength(0)
  })

  it('refuses private hosts', async () => {
    const result = await callTool('upload_media', { url: 'https://169.254.169.254/computeMetadata/v1/' })
    expect(result.isError).toBe(true)
  })

  it('explains an unreachable host or a download that breaks off', async () => {
    mocks.remote.set('https://down.example/a.mp4', () => {
      throw new TypeError('fetch failed')
    })
    const down = await callTool('upload_media', { url: 'https://down.example/a.mp4' })
    expect(down.content[0]!.text).toContain('Could not download')

    mocks.remote.set('https://flaky.example/a.mp4', () => new Response(new ReadableStream({
      pull(controller) {
        if (!(controller as any).sent) {
          (controller as any).sent = true
          controller.enqueue(new Uint8Array(MP4))
          return
        }
        controller.error(new Error('socket hang up'))
      },
    })))
    const flaky = await callTool('upload_media', { url: 'https://flaky.example/a.mp4' })
    expect(flaky.isError).toBe(true)
    expect(flaky.content[0]!.text).toContain('broke off')
    expect(publicObjects()).toHaveLength(0)
  })

  it('needs exactly one source and respects the upload limit', async () => {
    expect((await callTool('upload_media', {})).isError).toBe(true)
    mocks.rateLimited = true
    const limited = await callTool('upload_media', { data_base64: JPEG.toString('base64') })
    expect(limited.content[0]!.text).toContain('Upload limit')
  })
})

describe('storeMediaFromUrl', () => {
  // A server that sends no Content-Length (or lies about it) is cut off while streaming.
  it('stops at the cap while streaming and leaves nothing behind', async () => {
    const { storeMediaFromUrl } = await import('~~/server/utils/public-media')
    mocks.remote.set('https://cdn.example/stream.mp4', () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(MP4))
        controller.enqueue(new Uint8Array(4096))
        controller.close()
      },
    })))
    await expect(storeMediaFromUrl('https://cdn.example/stream.mp4', 1024)).rejects.toThrow(/larger than/)
    expect(publicObjects()).toHaveLength(0)
  })
})

describe('direct upload', () => {
  async function start(contentType: string, size: number) {
    const result = await callTool('start_media_upload', { content_type: contentType, size_bytes: size })
    return result.structuredContent as { upload_id: string, upload_url: string }
  }
  /** What the client's PUT to the session URI does. */
  function put(id: string, bytes: Buffer) {
    const session = mocks.sessions.find(s => s.name === `public-media/${id}`)!
    mocks.objects.set(session.name, { bytes, meta: session.opts.metadata, metageneration: 1 })
  }

  it('opens a session, then publishes the checked file, idempotently', async () => {
    const { upload_id: id, upload_url: url } = await start('video/mp4', MP4.length)
    expect(id).toMatch(/^[\w-]{21}\.mp4$/)
    expect(url).toContain('uploadType=resumable')
    expect(mocks.sessions[0]!.opts.metadata.contentType).toBe('video/mp4')

    const early = await callTool('finish_media_upload', { upload_id: id })
    expect(early.isError).toBe(true)
    expect(early.content[0]!.text).toContain('PUT')

    put(id, MP4)
    const done = await callTool('finish_media_upload', { upload_id: id })
    expect(done.isError).toBeUndefined()
    expect(done.structuredContent.url).toMatch(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/test-bucket\/o\/public-media%2F[\w-]{21}\.mp4\?alt=media&token=[\da-f-]{36}$/)
    const again = await callTool('finish_media_upload', { upload_id: id })
    expect(again.structuredContent.url).toBe(done.structuredContent.url)
  })

  it('deletes an upload whose bytes do not match the declared type', async () => {
    const { upload_id: id } = await start('video/mp4', HTML.length)
    put(id, HTML)
    const result = await callTool('finish_media_upload', { upload_id: id })
    expect(result.isError).toBe(true)
    expect(publicObjects()).toHaveLength(0)
  })

  it('refuses files over 200 MB, unknown types and made-up ids', async () => {
    expect((await callTool('start_media_upload', { content_type: 'video/mp4', size_bytes: 201 * 1024 * 1024 })).isError).toBe(true)
    expect((await callTool('start_media_upload', { content_type: 'text/html', size_bytes: 10 })).isError).toBe(true)
    expect((await callTool('finish_media_upload', { upload_id: '../blog/x.webp' })).isError).toBe(true)
    expect(mocks.sessions).toHaveLength(0)
  })
})
