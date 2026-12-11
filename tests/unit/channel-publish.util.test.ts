import { describe, expect, it } from 'vitest'
import {
  buildDiscordRequest,
  buildTelegramRequest,
  ChannelInputError,
  describeDiscordFailure,
  describeTelegramFailure,
  dropPublishSlot,
  isDiscordWebhookUrl,
  publicationExcerpt,
  redactSecrets,
  takePublishSlot,
  telegramPostUrl,
  telegramVisibleLength,
} from '~~/utils/channel-publish'

const ORIGIN = 'https://ravy.pro'
const NOON_MSK = new Date('2026-12-11T09:00:00.000Z')
const NIGHT_MSK = new Date('2026-12-11T23:30:00.000Z')
const HOUR = 60 * 60 * 1000

describe('takePublishSlot', () => {
  it('lets ten posts through in an hour and refuses the eleventh', () => {
    let slots: number[] = []
    const start = 1_000_000_000_000
    for (let i = 0; i < 10; i++) {
      const d = takePublishSlot(slots, start + i * 60_000)
      expect(d.ok).toBe(true)
      slots = d.slots
    }
    const refused = takePublishSlot(slots, start + 10 * 60_000)
    expect(refused.ok).toBe(false)
    // The oldest send leaves the window an hour after it happened.
    expect(refused.retryAt).toBe(start + HOUR)
  })

  // A fixed window would allow 20 in two minutes around its boundary.
  it('is a sliding window, not a fixed one', () => {
    const start = 1_000_000_000_000
    const slots = Array.from({ length: 10 }, (_, i) => start + i * 1000)
    expect(takePublishSlot(slots, start + HOUR - 1).ok).toBe(false)
    expect(takePublishSlot(slots, start + HOUR + 1).ok).toBe(true)
  })

  it('drops expired and malformed entries', () => {
    const now = 2_000_000_000_000
    const d = takePublishSlot([now - 2 * HOUR, 'x', null, now - 1000], now)
    expect(d.slots).toEqual([now - 1000, now])
  })

  it('gives one slot back', () => {
    expect(dropPublishSlot([1, 2, 2, 3], 2)).toEqual([1, 2, 3])
    expect(dropPublishSlot([1, 3], 2)).toEqual([1, 3])
    expect(dropPublishSlot(undefined, 2)).toEqual([])
  })
})

describe('redactSecrets', () => {
  it('replaces the secret and its URL-encoded form', () => {
    const token = '123456:ABC-def_ghi'
    const text = `GET https://api.telegram.org/bot${token}/sendMessage and ${encodeURIComponent(token)}`
    const out = redactSecrets(text, [token])
    expect(out).not.toContain('ABC-def_ghi')
    expect(out).toContain('[redacted]')
  })

  it('ignores empty and very short secrets', () => {
    expect(redactSecrets('abc', ['', null, undefined, 'a'])).toBe('abc')
  })
})

describe('publicationExcerpt', () => {
  it('keeps the first 100 characters without splitting an emoji', () => {
    expect(publicationExcerpt('a'.repeat(150))).toHaveLength(100)
    const emoji = publicationExcerpt('🎮'.repeat(120))
    expect(Array.from(emoji)).toHaveLength(100)
    expect(emoji.endsWith('🎮')).toBe(true)
  })
})

describe('buildTelegramRequest', () => {
  it('converts markdown to Telegram HTML by default', () => {
    const r = buildTelegramRequest({ text: '**New** build is out: [notes](/blogs/x) & more' }, ORIGIN, NOON_MSK)
    expect(r.method).toBe('sendMessage')
    expect(r.payload).toMatchObject({
      parse_mode: 'HTML',
      text: '<b>New</b> build is out: <a href="https://ravy.pro/blogs/x">notes</a> &amp; more',
      link_preview_options: { is_disabled: false },
      disable_notification: false,
    })
  })

  it('passes HTML through untouched', () => {
    const r = buildTelegramRequest({ text: '<b>Hi</b>', format: 'html', disable_preview: true }, ORIGIN, NOON_MSK)
    expect(r.payload).toMatchObject({ text: '<b>Hi</b>', link_preview_options: { is_disabled: true } })
  })

  it('never carries a chat id: the server adds it', () => {
    const r = buildTelegramRequest({ text: 'x', chat_id: '@someone-else' }, ORIGIN, NOON_MSK)
    expect(r.payload).not.toHaveProperty('chat_id')
  })

  it('sends a photo or a video with the text as its caption', () => {
    const photo = buildTelegramRequest({ text: 'Cover', image_url: 'https://cdn.example/a.jpg' }, ORIGIN, NOON_MSK)
    expect(photo).toMatchObject({ method: 'sendPhoto', media: 'photo', payload: { photo: 'https://cdn.example/a.jpg', caption: 'Cover' } })
    const video = buildTelegramRequest({ text: 'Clip', video_url: 'https://cdn.example/a.mp4' }, ORIGIN, NOON_MSK)
    expect(video).toMatchObject({ method: 'sendVideo', media: 'video', payload: { video: 'https://cdn.example/a.mp4', caption: 'Clip', supports_streaming: true } })
  })

  it('goes out silently at night, Moscow time', () => {
    expect(buildTelegramRequest({ text: 'x' }, ORIGIN, NIGHT_MSK).payload.disable_notification).toBe(true)
  })

  it('refuses bad input with a fixable message', () => {
    const bad: Array<Record<string, unknown>> = [
      {},
      { text: '   ' },
      { text: 'x', format: 'MarkdownV2' },
      { text: 'x', image_url: 'https://a.example/a.jpg', video_url: 'https://a.example/a.mp4' },
      { text: 'x', image_url: 'http://a.example/a.jpg' },
      { text: 'x', video_url: 'not a url' },
      { text: 'x', disable_preview: 'yes' },
      { text: 'x'.repeat(4097) },
      { text: 'x'.repeat(1025), image_url: 'https://a.example/a.jpg' },
    ]
    for (const input of bad)
      expect(() => buildTelegramRequest(input, ORIGIN, NOON_MSK), JSON.stringify(input).slice(0, 80)).toThrow(ChannelInputError)
  })

  it('counts the caption limit on visible text, not on markup', () => {
    const html = `<b>${'x'.repeat(1000)}</b>`
    expect(telegramVisibleLength(html)).toBe(1000)
    expect(() => buildTelegramRequest({ text: html, format: 'html', image_url: 'https://a.example/a.jpg' }, ORIGIN, NOON_MSK)).not.toThrow()
    expect(telegramVisibleLength('a &amp; b &lt;')).toBe(7)
  })
})

describe('telegramPostUrl', () => {
  it('links by the chat username, the configured @name, or the private -100 id', () => {
    expect(telegramPostUrl({ username: 'xploitgames' }, '-1001234', 5)).toBe('https://t.me/xploitgames/5')
    expect(telegramPostUrl(undefined, '@xploitgames', 6)).toBe('https://t.me/xploitgames/6')
    expect(telegramPostUrl({ id: -1001234567 }, '-1001234567', 7)).toBe('https://t.me/c/1234567/7')
    expect(telegramPostUrl(undefined, '478051581', 8)).toBeNull()
  })
})

describe('discord', () => {
  it('accepts only Discord webhook URLs', () => {
    expect(isDiscordWebhookUrl('https://discord.com/api/webhooks/123/abc_DEF-1')).toBe(true)
    expect(isDiscordWebhookUrl('https://discordapp.com/api/v10/webhooks/123/abc')).toBe(true)
    expect(isDiscordWebhookUrl('https://canary.discord.com/api/webhooks/123/abc')).toBe(true)
    for (const url of ['http://discord.com/api/webhooks/1/a', 'https://discord.com.evil.example/api/webhooks/1/a', 'https://evil.example/?https://discord.com/api/webhooks/1/a', 'https://discord.com/api/webhooks/1/a?thread_id=2', ''])
      expect(isDiscordWebhookUrl(url), url).toBe(false)
  })

  it('builds the body with no mention pings', () => {
    expect(buildDiscordRequest({ content: '@everyone new build' })).toEqual({ content: '@everyone new build', allowed_mentions: { parse: [] } })
  })

  it('puts the title, link and image in one embed', () => {
    const body = buildDiscordRequest({ content: 'x', image_url: 'https://a.example/a.png', embed_title: 'Patch notes', embed_url: 'https://ravy.pro/blogs/x' })
    expect(body.embeds).toEqual([{ title: 'Patch notes', url: 'https://ravy.pro/blogs/x', image: { url: 'https://a.example/a.png' } }])
    expect(buildDiscordRequest({ content: 'x', image_url: 'https://a.example/a.png' }).embeds).toEqual([{ image: { url: 'https://a.example/a.png' } }])
  })

  it('refuses bad input', () => {
    for (const input of [{}, { content: 'x'.repeat(2001) }, { content: 'x', embed_url: 'https://a.example' }, { content: 'x', embed_title: 't'.repeat(257) }, { content: 'x', image_url: 'ftp://a' }])
      expect(() => buildDiscordRequest(input), JSON.stringify(input).slice(0, 60)).toThrow(ChannelInputError)
  })
})

describe('failure descriptions', () => {
  it('names the env var for a token or channel problem', () => {
    expect(describeTelegramFailure(401, 'Unauthorized')).toMatchObject({ kind: 'config' })
    expect(describeTelegramFailure(401, 'Unauthorized').message).toContain('NUXT_TELEGRAM_BOT_TOKEN')
    expect(describeTelegramFailure(400, 'Bad Request: chat not found').message).toContain('NUXT_TELEGRAM_CHANNEL_ID')
    expect(describeTelegramFailure(403, 'Forbidden: bot is not a member of the channel chat')).toMatchObject({ kind: 'config' })
  })

  it('explains media and HTML errors', () => {
    expect(describeTelegramFailure(400, 'Bad Request: failed to get HTTP URL content').message).toContain('20 MB')
    expect(describeTelegramFailure(400, 'Bad Request: can\'t parse entities: Unsupported start tag "div"').message).toContain('Allowed tags')
    expect(describeTelegramFailure(429, 'Too Many Requests', 17).message).toContain('17 s')
    expect(describeTelegramFailure(502, 'Bad Gateway')).toMatchObject({ kind: 'server' })
  })

  it('maps Discord statuses', () => {
    expect(describeDiscordFailure(404, { message: 'Unknown Webhook' }).message).toContain('NUXT_DISCORD_WEBHOOK_URL')
    expect(describeDiscordFailure(429, { retry_after: 1.2 }).message).toContain('2 s')
    expect(describeDiscordFailure(400, { message: 'Invalid Form Body', errors: { content: {} } })).toMatchObject({ kind: 'input' })
    expect(describeDiscordFailure(500, {})).toMatchObject({ kind: 'server' })
  })
})
