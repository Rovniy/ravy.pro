import { isQuietHour } from './channel-post'
import { markdownToTelegramBlocks, TELEGRAM_MAX_CHARS } from './telegram'

/**
 * Pure helpers for the MCP tools that post to the owner's Telegram channel and
 * Discord channel. The sends, the hourly limit and the log live in
 * `server/utils/channel-publish.ts`; everything here is unit-tested in
 * `tests/unit/channel-publish.util.test.ts`.
 *
 * The destination is never an input: the Telegram chat and the Discord webhook
 * come from server config only, so these builders do not take one.
 */

export type PublishChannel = 'telegram' | 'discord'

export const MAX_PUBLISHES_PER_HOUR = 10
export const PUBLISH_WINDOW_MS = 60 * 60 * 1000
/** Telegram's limit for a photo or video caption (a text message gets 4096). */
export const TELEGRAM_CAPTION_MAX = 1024
export const DISCORD_CONTENT_MAX = 2000
export const DISCORD_EMBED_TITLE_MAX = 256
/** How much of a post's text the publication log keeps. */
export const PUBLICATION_EXCERPT_CHARS = 100

/** A mistake in the tool input the model can fix. */
export class ChannelInputError extends Error {}

export interface SlotDecision {
  ok: boolean
  /** The window's timestamps (ms) to store: the last hour's sends, plus now when ok. */
  slots: number[]
  /** When ok is false: the moment (ms) the next send becomes possible. */
  retryAt: number | null
}

/**
 * A sliding hourly window. Unlike the fixed windows of `assertRateLimit`, it
 * cannot let 2 × limit posts through around a window boundary.
 */
export function takePublishSlot(slots: unknown, now: number, limit = MAX_PUBLISHES_PER_HOUR, windowMs = PUBLISH_WINDOW_MS): SlotDecision {
  const recent = (Array.isArray(slots) ? slots : [])
    .filter((t): t is number => typeof t === 'number' && t > now - windowMs)
    .sort((a, b) => a - b)
  if (recent.length >= limit)
    return { ok: false, slots: recent, retryAt: recent[recent.length - limit]! + windowMs }
  return { ok: true, slots: [...recent, now], retryAt: null }
}

/** Gives a slot back after a send that certainly did not go out. */
export function dropPublishSlot(slots: unknown, slot: number): number[] {
  const list = (Array.isArray(slots) ? slots : []).filter((t): t is number => typeof t === 'number')
  const i = list.indexOf(slot)
  if (i >= 0)
    list.splice(i, 1)
  return list
}

/** Replaces every occurrence of a secret (and its URL-encoded form) with [redacted]. */
export function redactSecrets(text: string, secrets: Array<string | null | undefined>): string {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (!secret || secret.length < 6)
      continue
    for (const form of new Set([secret, encodeURIComponent(secret)]))
      out = out.split(form).join('[redacted]')
  }
  return out
}

/** The first 100 characters of a post, for the publication log. Never splits a surrogate pair. */
export function publicationExcerpt(text: string): string {
  return Array.from(String(text ?? '').trim()).slice(0, PUBLICATION_EXCERPT_CHARS).join('')
}

function optionalString(value: unknown, name: string): string {
  if (value === undefined || value === null)
    return ''
  if (typeof value !== 'string')
    throw new ChannelInputError(`${name} must be a string.`)
  return value.trim()
}

function optionalHttpsUrl(value: unknown, name: string): string {
  const raw = optionalString(value, name)
  if (!raw)
    return ''
  let url: URL
  try {
    url = new URL(raw)
  }
  catch {
    throw new ChannelInputError(`${name} is not a valid URL.`)
  }
  if (url.protocol !== 'https:')
    throw new ChannelInputError(`${name} must be an https:// URL.`)
  return url.toString()
}

function optionalBoolean(value: unknown, name: string): boolean {
  if (value === undefined || value === null)
    return false
  if (typeof value !== 'boolean')
    throw new ChannelInputError(`${name} must be true or false.`)
  return value
}

/**
 * Characters Telegram counts in an HTML message: tags dropped, each entity
 * one character. JS string length is UTF-16 units, which is what Telegram
 * counts too.
 */
export function telegramVisibleLength(html: string): number {
  return html.replace(/<[^>]*>/g, '').replace(/&(?:lt|gt|amp|quot|#\d+|#x[\da-f]+);/gi, '_').length
}

export interface TelegramRequest {
  method: 'sendMessage' | 'sendPhoto' | 'sendVideo'
  /** Everything but chat_id, which the server adds from its own config. */
  payload: Record<string, unknown>
  media: 'photo' | 'video' | null
}

/**
 * Tool input → one Bot API call. Markdown (the default) is converted to
 * Telegram HTML by the converter the TIL draft notices use, since Telegram's
 * own MarkdownV2 makes every unescaped "." or "-" a hard error. With a photo
 * or video the text becomes its caption. Between 23:00 and 09:00 Moscow time
 * the post goes out silently, like the site's own channel posts.
 */
export function buildTelegramRequest(input: Record<string, unknown>, origin: string, now: Date): TelegramRequest {
  const text = optionalString(input.text, 'text')
  if (!text)
    throw new ChannelInputError('text is required.')
  const format = input.format ?? 'markdown'
  if (format !== 'markdown' && format !== 'html')
    throw new ChannelInputError('format must be "markdown" or "html".')
  const html = format === 'html' ? text : markdownToTelegramBlocks(text, origin).join('\n\n')

  const image = optionalHttpsUrl(input.image_url, 'image_url')
  const video = optionalHttpsUrl(input.video_url, 'video_url')
  if (image && video)
    throw new ChannelInputError('Pass image_url or video_url, not both: one Telegram post carries one of them.')
  const disablePreview = optionalBoolean(input.disable_preview, 'disable_preview')
  const media = image ? 'photo' : video ? 'video' : null

  const length = telegramVisibleLength(html)
  if (!length)
    throw new ChannelInputError('text is empty after formatting.')
  const limit = media ? TELEGRAM_CAPTION_MAX : TELEGRAM_MAX_CHARS
  if (length > limit) {
    throw new ChannelInputError(media
      ? `The text is ${length} characters; Telegram allows ${limit} in a photo or video caption. Shorten it, or post it without media.`
      : `The text is ${length} characters; Telegram allows ${limit} in one message.`)
  }

  const common = { parse_mode: 'HTML', disable_notification: isQuietHour(now) }
  if (media === 'photo')
    return { method: 'sendPhoto', media, payload: { ...common, photo: image, caption: html } }
  if (media === 'video')
    return { method: 'sendVideo', media, payload: { ...common, video, caption: html, supports_streaming: true } }
  return { method: 'sendMessage', media, payload: { ...common, text: html, link_preview_options: { is_disabled: disablePreview } } }
}

/**
 * Link to a channel post: by the username Telegram reports for the chat, else
 * the configured @username, else the t.me/c/ form for a private -100… id.
 */
export function telegramPostUrl(chat: { username?: unknown, id?: unknown } | undefined, configured: string, messageId: number): string | null {
  if (typeof chat?.username === 'string' && chat.username)
    return `https://t.me/${chat.username}/${messageId}`
  if (configured.startsWith('@'))
    return `https://t.me/${configured.slice(1)}/${messageId}`
  const id = String(chat?.id ?? configured)
  return /^-100\d+$/.test(id) ? `https://t.me/c/${id.slice(4)}/${messageId}` : null
}

/** Only an https Discord webhook URL, so a mistyped secret is never sent anywhere else. */
export function isDiscordWebhookUrl(value: string): boolean {
  return /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+$/.test(value)
}

/**
 * Tool input → a webhook execute body. `allowed_mentions: { parse: [] }`
 * keeps @everyone, @here and role or user mentions from pinging anyone: a
 * model-written text must not be able to wake up the whole server.
 */
export function buildDiscordRequest(input: Record<string, unknown>): Record<string, unknown> {
  const content = optionalString(input.content, 'content')
  if (!content)
    throw new ChannelInputError('content is required.')
  if (content.length > DISCORD_CONTENT_MAX)
    throw new ChannelInputError(`content is ${content.length} characters; Discord allows ${DISCORD_CONTENT_MAX}.`)
  const image = optionalHttpsUrl(input.image_url, 'image_url')
  const title = optionalString(input.embed_title, 'embed_title')
  const url = optionalHttpsUrl(input.embed_url, 'embed_url')
  if (title.length > DISCORD_EMBED_TITLE_MAX)
    throw new ChannelInputError(`embed_title is ${title.length} characters; Discord allows ${DISCORD_EMBED_TITLE_MAX}.`)
  if (url && !title)
    throw new ChannelInputError('embed_url needs embed_title: Discord turns the embed title into the link.')

  const embed = {
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
    ...(image ? { image: { url: image } } : {}),
  }
  return {
    content,
    allowed_mentions: { parse: [] },
    ...(Object.keys(embed).length ? { embeds: [embed] } : {}),
  }
}

export type PublishFailureKind = 'input' | 'config' | 'rate' | 'server'

export interface PublishFailure {
  kind: PublishFailureKind
  message: string
}

/**
 * A refused Bot API call → what to tell the model. A 4xx means nothing was
 * posted; after a 5xx (kind 'server') the outcome is not certain.
 */
export function describeTelegramFailure(status: number, description: string, retryAfter?: unknown): PublishFailure {
  const said = description ? ` Telegram said: ${description}` : ''
  if (status === 401 || status === 404)
    return { kind: 'config', message: 'Telegram did not accept the bot token. Check NUXT_TELEGRAM_BOT_TOKEN on the server. Nothing was posted.' }
  if (status === 403 || /chat not found|not enough rights|administrator|not a member/i.test(description))
    return { kind: 'config', message: `The bot cannot post to the channel set in NUXT_TELEGRAM_CHANNEL_ID: add it to the channel as an admin allowed to post messages. Nothing was posted.${said}` }
  if (status === 429) {
    const wait = typeof retryAfter === 'number' ? ` Retry in ${retryAfter} s.` : ''
    return { kind: 'rate', message: `Telegram is rate-limiting the bot. Nothing was posted.${wait}` }
  }
  if (/HTTP URL content|wrong file identifier|failed to get|web page content|file is too big|wrong type of/i.test(description))
    return { kind: 'input', message: `Telegram could not fetch the media from the URL. It downloads photos up to 5 MB and videos up to 20 MB by URL, and the link must be public and point at the file itself. Nothing was posted.${said}` }
  if (/can't parse entities|unsupported start tag|can't find end|unclosed/i.test(description))
    return { kind: 'input', message: `Telegram could not parse the HTML. Allowed tags: b, i, u, s, a href, code, pre, blockquote, tg-spoiler; write <, > and & elsewhere as &lt; &gt; &amp;. Nothing was posted.${said}` }
  if (status >= 400 && status < 500)
    return { kind: 'input', message: `Telegram rejected the message. Nothing was posted.${said}` }
  return { kind: 'server', message: `Telegram had a server error (HTTP ${status}). The post most likely did not go out; check the channel before trying again.${said}` }
}

/** A refused webhook call → what to tell the model. */
export function describeDiscordFailure(status: number, body: Record<string, unknown>): PublishFailure {
  const errors = body.errors ? ` ${JSON.stringify(body.errors).slice(0, 500)}` : ''
  const said = typeof body.message === 'string' ? ` Discord said: ${body.message}${errors}` : ''
  if (status === 401 || status === 403 || status === 404)
    return { kind: 'config', message: 'Discord did not accept the webhook: it was deleted, or NUXT_DISCORD_WEBHOOK_URL on the server is wrong. Create a new webhook and update the secret. Nothing was posted.' }
  if (status === 429) {
    const wait = typeof body.retry_after === 'number' ? ` Retry in ${Math.ceil(body.retry_after)} s.` : ''
    return { kind: 'rate', message: `Discord is rate-limiting the webhook. Nothing was posted.${wait}` }
  }
  if (status >= 400 && status < 500)
    return { kind: 'input', message: `Discord rejected the message. Nothing was posted.${said}` }
  return { kind: 'server', message: `Discord had a server error (HTTP ${status}). Check the channel before trying again.${said}` }
}
