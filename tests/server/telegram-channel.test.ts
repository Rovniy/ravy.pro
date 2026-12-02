import type { BlogPostRecord } from '~~/utils/blog-post'
import type { TilNoteRecord } from '~~/utils/til'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeRecord } from '~~/utils/blog-post'
import { normalizeNote } from '~~/utils/til'
import { createFakeFirestore } from '../helpers/fake-firestore'

// The channel: a post goes out once on the save that takes it live, a note
// goes out as video, text or a video reply when the shorts bot calls, and the
// ledger keeps every message to exactly one send.

let fake = createFakeFirestore()
const mocks = vi.hoisted(() => ({
  notes: new Map<string, TilNoteRecord>(),
  calls: [] as Array<{ method: string, body: Record<string, unknown> }>,
  failing: new Set<string>(),
  teaser: 'Сто вкладок держали сто соединений, и сервер это чувствовал. Оставили одно.' as string | null,
  headers: {} as Record<string, string>,
  slug: '',
  nextId: 100,
}))

vi.mock('~~/server/utils/firebase-admin', () => ({ getDb: () => fake.db }))
vi.mock('~~/server/utils/report-error', () => ({ reportServerEvent: vi.fn(), reportServerError: vi.fn() }))
vi.mock('~~/server/utils/indexnow', () => ({ pingIndexNow: vi.fn(async () => {}) }))
vi.mock('~~/server/utils/blog-store', () => ({ savePost: vi.fn(async () => {}) }))
vi.mock('~~/server/utils/til-store', () => ({ getNote: vi.fn(async (slug: string) => mocks.notes.get(slug) ?? null) }))

const SECRET = 'hook-secret'
const NOW = '2026-11-14T20:00:00.000Z'
const CHANNEL = '@xploitgames'

function post(published = true): BlogPostRecord {
  return normalizeRecord({
    slug: 'ws-tabs',
    title: 'Одно соединение на все вкладки',
    description: 'Как держать одно WebSocket-соединение.',
    image: '/media/blog/ws-tabs/cover.webp',
    tags: ['dev'],
    locale: 'ru_RU',
    markdown: 'Текст поста.',
    published,
  }, { now: NOW })
}

function note(youtube?: TilNoteRecord['youtube'], published = true): TilNoteRecord {
  const n = normalizeNote({ slug: 'node-hang', title: 'How do I restart a hung Node container?', topics: ['devops'], markdown: 'Use a watchdog.', published }, { now: NOW })
  return youtube ? { ...n, youtube } : n
}

const sent = () => mocks.calls.filter(c => c.body.chat_id === CHANNEL)
const ledger = (key: string) => fake.docs.get(`telegram_channel/${key}`)

beforeEach(() => {
  vi.resetModules()
  fake = createFakeFirestore()
  mocks.notes = new Map()
  mocks.calls = []
  mocks.failing = new Set()
  mocks.teaser = 'Сто вкладок держали сто соединений, и сервер это чувствовал. Оставили одно.'
  mocks.headers = { authorization: `Bearer ${SECRET}` }
  mocks.nextId = 100
  process.env.TELEGRAM_TEST_SEND = '1'
  vi.stubGlobal('useRuntimeConfig', () => ({
    telegramBotToken: 'bot-token',
    telegramChatId: '478051581',
    telegramChannelId: CHANNEL,
    channelHookSecret: SECRET,
    openaiApiKey: 'sk-test',
  }))
  vi.stubGlobal('getRequestHeader', (_e: unknown, name: string) => mocks.headers[name.toLowerCase()])
  vi.stubGlobal('getRouterParam', () => mocks.slug)
  vi.stubGlobal('createError', (opts: { statusCode: number, statusMessage: string }) => Object.assign(new Error(opts.statusMessage), { statusCode: opts.statusCode }))
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.startsWith('https://api.openai.com/')) {
      if (mocks.teaser === null)
        return new Response('overloaded', { status: 503 })
      return new Response(JSON.stringify({ output: [{ content: [{ type: 'output_text', text: mocks.teaser }] }] }), { status: 200 })
    }
    const method = url.split('/').pop()!
    mocks.calls.push({ method, body: JSON.parse(String(init.body)) })
    if (mocks.failing.has(method))
      return new Response(JSON.stringify({ ok: false, description: 'Bad Request' }), { status: 400 })
    return new Response(JSON.stringify({ ok: true, result: { message_id: mocks.nextId++ } }), { status: 200 })
  }))
})
afterEach(() => {
  delete process.env.TELEGRAM_TEST_SEND
})

describe('persistPost → channel', () => {
  async function persist(record: BlogPostRecord, existing: BlogPostRecord | null) {
    const { persistPost } = await import('~~/server/utils/blog-save')
    await persistPost(record, existing)
  }

  it('posts the cover, the model\'s teaser and a button once, on the save that takes it live', async () => {
    await persist(post(true), post(false))
    expect(sent().map(c => c.method)).toEqual(['sendPhoto'])
    const body = sent()[0]!.body
    expect(body.photo).toBe('https://ravy.pro/_ipx/f_jpeg&w_1280/media/blog/ws-tabs/cover.webp')
    expect(body.caption).toBe('<b>Одно соединение на все вкладки</b>\n\nСто вкладок держали сто соединений, и сервер это чувствовал. Оставили одно.\n\n#Development')
    expect(body.reply_markup).toEqual({ inline_keyboard: [[{ text: 'Читать статью →', url: 'https://ravy.pro/blogs/ws-tabs?utm_source=telegram&utm_medium=channel&utm_campaign=blog' }]] })
    expect(ledger('blog-ws-tabs')).toMatchObject({ status: 'sent', format: 'photo', messageId: 100 })
    // The owner hears where it went.
    expect(mocks.calls.at(-1)!.body.text).toContain('https://t.me/xploitgames/100')
  })

  it('does not post an edit, a draft, or a republish', async () => {
    await persist(post(true), post(true))
    await persist(post(false), null)
    expect(sent()).toEqual([])
    await persist(post(true), post(false))
    await persist(post(false), post(true))
    await persist(post(true), post(false))
    expect(sent()).toHaveLength(1)
  })

  it('falls back to the description when the model fails, and to text when the photo is refused', async () => {
    mocks.teaser = null
    mocks.failing.add('sendPhoto')
    await persist(post(true), post(false))
    expect(sent().map(c => c.method)).toEqual(['sendPhoto', 'sendMessage'])
    expect(sent()[1]!.body.text).toContain('Как держать одно WebSocket-соединение.')
    expect(ledger('blog-ws-tabs')).toMatchObject({ format: 'text' })
    expect(mocks.calls.at(-1)!.body.text).toContain('модель не ответила')
  })

  it('releases the claim when Telegram refuses everything, so a later publish can retry', async () => {
    mocks.failing.add('sendPhoto').add('sendMessage')
    await expect(persist(post(true), post(false))).resolves.toBeUndefined()
    expect(ledger('blog-ws-tabs')).toBeUndefined()
    expect(mocks.calls.at(-1)!.body.text).toContain('не ушёл в канал')
  })

  it('stays off without TELEGRAM_TEST_SEND outside production', async () => {
    delete process.env.TELEGRAM_TEST_SEND
    await persist(post(true), post(false))
    expect(mocks.calls).toEqual([])
  })
})

describe('pOST /api/telegram/channel/til/[slug]', () => {
  async function call(slug = 'node-hang') {
    mocks.slug = slug
    const h = (await import('~~/server/api/telegram/channel/til/[slug].post')).default as unknown as (e: unknown) => Promise<{ ok: boolean, action: string }>
    return h({})
  }
  const short = (data: Record<string, unknown>) => fake.docs.set('til_shorts/node-hang', data)
  const PUBLIC = { id: 'abcdefghijk', status: 'public' as const, uploadedAt: NOW, publishedAt: NOW }

  it('rejects a call without the secret', async () => {
    mocks.notes.set('node-hang', note(PUBLIC))
    mocks.headers = {}
    await expect(call()).rejects.toMatchObject({ statusCode: 401 })
    mocks.headers = { authorization: 'Bearer wrong' }
    await expect(call()).rejects.toMatchObject({ statusCode: 401 })
    expect(mocks.calls).toEqual([])
  })

  it('posts the Short by file_id once it is public, and only once', async () => {
    mocks.notes.set('node-hang', note(PUBLIC))
    short({ status: 'public', telegramFileId: 'FILE123' })
    await expect(call()).resolves.toEqual({ ok: true, action: 'video' })
    expect(sent()[0]).toMatchObject({ method: 'sendVideo', body: { video: 'FILE123', supports_streaming: true } })
    expect(sent()[0]!.body.caption).toContain('<b>How do I restart a hung Node container?</b>')
    await expect(call()).resolves.toEqual({ ok: true, action: 'already' })
    expect(sent()).toHaveLength(1)
  })

  it('waits while the Short is private or still being made', async () => {
    mocks.notes.set('node-hang', note({ id: 'abcdefghijk', status: 'private', uploadedAt: NOW }))
    await expect(call()).resolves.toEqual({ ok: true, action: 'waiting' })
    mocks.notes.set('node-hang', note())
    short({ status: 'rendering' })
    await expect(call()).resolves.toEqual({ ok: true, action: 'waiting' })
    expect(sent()).toEqual([])
  })

  it('posts text when the Short failed, then the video as a reply when it turns up', async () => {
    mocks.notes.set('node-hang', note())
    short({ status: 'failed' })
    await expect(call()).resolves.toEqual({ ok: true, action: 'text' })
    expect(sent()[0]).toMatchObject({ method: 'sendMessage' })
    expect(sent()[0]!.body.text).toContain('Use a watchdog.')

    mocks.notes.set('node-hang', note(PUBLIC))
    short({ status: 'public', telegramFileId: 'FILE123' })
    await expect(call()).resolves.toEqual({ ok: true, action: 'video-reply' })
    expect(sent()[1]!.body).toMatchObject({ video: 'FILE123', reply_parameters: { message_id: 100 } })
    await expect(call()).resolves.toEqual({ ok: true, action: 'already' })
    expect(sent()).toHaveLength(2)
  })

  it('posts text with a YouTube button for a public Short the bot kept no file_id for', async () => {
    mocks.notes.set('node-hang', note(PUBLIC))
    await expect(call()).resolves.toEqual({ ok: true, action: 'text' })
    expect((sent()[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ url: string }>> }).inline_keyboard[0]![1]!.url).toBe('https://youtu.be/abcdefghijk')
  })

  it('answers 409 for a draft, 404 for a missing note and 502 when Telegram refuses', async () => {
    mocks.notes.set('node-hang', note(undefined, false))
    await expect(call()).rejects.toMatchObject({ statusCode: 409 })
    await expect(call('nope')).rejects.toMatchObject({ statusCode: 404 })
    mocks.notes.set('node-hang', note())
    mocks.failing.add('sendMessage')
    await expect(call()).rejects.toMatchObject({ statusCode: 502 })
    expect(ledger('til-node-hang')).toBeUndefined()
  })
})
