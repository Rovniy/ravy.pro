import type { BlogPostRecord } from '~~/utils/blog-post'
import process from 'node:process'
import { baseData } from '~~/data'
import {
  blogCaption,
  channelImageUrl,
  channelMessageUrl,
  cleanTeaser,
  isQuietHour,
  noteKeyboard,
  postKeyboard,
  responseText,
  teaserPrompt,
  tilTextMessage,
  tilVideoCaption,
  withUtm,
} from '~~/utils/channel-post'
import { escapeTelegramHtml } from '~~/utils/telegram'
import { publicVideo } from '~~/utils/til'
import { getDb } from './firebase-admin'
import { reportServerEvent } from './report-error'
import { sendTelegramMessage, telegramApi } from './telegram'
import { getNote } from './til-store'
import { UNSLOP_MODEL } from './unslop'

/**
 * Posts new blog posts and TIL notes to the Telegram channel
 * (`NUXT_TELEGRAM_CHANNEL_ID`, @xploitgames) with the owner's bot, which is an
 * admin there.
 *
 * - A post goes out from `persistPost` on the save that takes it live: the
 *   cover as a photo, a short announcement the model writes in the post's
 *   language (the description when the model fails), hashtags and a button.
 * - A note goes out when the shorts bot calls `/api/telegram/channel/til/<slug>`:
 *   as the Short itself (re-sent by `file_id`, so it plays in the feed) once
 *   the video is public, or as text if the Short failed or was deleted. A video
 *   that turns up after the text went out is posted as a reply to it.
 *
 * Every message is claimed first in `telegram_channel/{key}`, in a
 * transaction, so two instances, a republish or a repeated call from the bot
 * never post twice. Best-effort like the draft notices: production only (or
 * a test that sets `TELEGRAM_TEST_SEND`), and a failed post is reported, never
 * fails the save behind it.
 */

const LEDGER = 'telegram_channel'
/** A claim older than this is taken to be from a send that died. */
const CLAIM_TTL_MS = 5 * 60_000
/** til_shorts statuses of a run still in progress: its video may yet come. */
const SHORT_ACTIVE = new Set(['queued', 'scripting', 'voicing', 'rendering', 'uploading'])
const TEASER_TIMEOUT_MS = 30_000

interface LedgerEntry {
  status: 'sending' | 'sent'
  claimedAt?: string
  format?: 'photo' | 'video' | 'text'
  messageId?: number
}

interface SentMessage {
  message_id: number
}

export type NoteChannelAction = 'video' | 'video-reply' | 'text' | 'already' | 'waiting' | 'draft' | 'missing' | 'disabled'

/** The channel to post to, or null when posting is off here. */
export function channelId(): string | null {
  if (import.meta.dev || (process.env.NODE_ENV !== 'production' && !process.env.TELEGRAM_TEST_SEND))
    return null
  const { telegramChannelId } = useRuntimeConfig()
  return telegramChannelId ? String(telegramChannelId) : null
}

const ledgerRef = (key: string) => getDb().collection(LEDGER).doc(key)

async function readLedger(key: string): Promise<LedgerEntry | null> {
  const snap = await ledgerRef(key).get()
  return snap.exists ? snap.data() as LedgerEntry : null
}

/** True when this caller may send `key`: nobody sent it and nobody is sending it now. */
async function claim(key: string): Promise<boolean> {
  const ref = ledgerRef(key)
  return getDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const cur = snap.exists ? snap.data() as LedgerEntry : null
    if (cur?.status === 'sent')
      return false
    if (cur?.status === 'sending' && Date.now() - Date.parse(cur.claimedAt ?? '') < CLAIM_TTL_MS)
      return false
    tx.set(ref, { status: 'sending', claimedAt: new Date().toISOString() })
    return true
  })
}

async function markSent(key: string, data: Record<string, unknown>): Promise<void> {
  await ledgerRef(key).set({ ...data, status: 'sent', sentAt: new Date().toISOString() })
}

/** Lets a later call try again after a failed send. */
async function release(key: string): Promise<void> {
  await ledgerRef(key).delete().catch(() => {})
}

async function tellOwner(channel: string, messageId: number, title: string, note = ''): Promise<void> {
  const url = channelMessageUrl(channel, messageId)
  const link = url ? `<a href="${url}">${escapeTelegramHtml(title)}</a>` : `<b>${escapeTelegramHtml(title)}</b>`
  await sendTelegramMessage(`📣 В канале: ${link}${note ? `\n${note}` : ''}`)
}

/** The model's announcement for a post. Throws on any failure; the caller falls back. */
export async function generateTeaser(post: BlogPostRecord, apiKey: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const { instructions, input } = teaserPrompt(post)
  const res = await fetchImpl('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: UNSLOP_MODEL,
      instructions,
      input,
      store: false,
      reasoning: { effort: 'low' },
      // Reasoning tokens count here too; the answer itself is ~200.
      max_output_tokens: 4000,
    }),
    signal: AbortSignal.timeout(TEASER_TIMEOUT_MS),
  })
  if (!res.ok)
    throw new Error(`OpenAI ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
  return cleanTeaser(responseText(await res.json()))
}

async function postTeaser(post: BlogPostRecord): Promise<{ teaser: string, generated: boolean }> {
  const { openaiApiKey } = useRuntimeConfig()
  if (openaiApiKey) {
    try {
      const teaser = await generateTeaser(post, String(openaiApiKey))
      if (teaser)
        return { teaser, generated: true }
    }
    catch (err) {
      reportServerEvent('WARNING', 'Channel teaser failed', { kind: 'telegram-channel', slug: post.slug, detail: String(err) })
    }
  }
  return { teaser: post.description, generated: false }
}

/**
 * Posts a blog post that just went live. Called from `persistPost` on the
 * draft → published save; a post already in the ledger (published before,
 * then unpublished and republished) is not posted again.
 */
export async function announcePost(post: BlogPostRecord): Promise<void> {
  const channel = channelId()
  if (!channel)
    return
  const key = `blog-${post.slug}`
  try {
    if (!await claim(key))
      return
  }
  catch (err) {
    reportServerEvent('WARNING', 'Channel ledger unavailable', { kind: 'telegram-channel', slug: post.slug, detail: String(err) })
    return
  }

  try {
    const origin = baseData.site.url
    const { teaser, generated } = await postTeaser(post)
    const url = withUtm(`${origin}${post.path}`, 'blog')
    const caption = blogCaption(post, teaser)
    const common = { chat_id: channel, parse_mode: 'HTML', reply_markup: postKeyboard(url, post.locale), disable_notification: isQuietHour(new Date()) }

    let format: LedgerEntry['format'] = 'photo'
    let sent = await telegramApi<SentMessage>('sendPhoto', { ...common, photo: channelImageUrl(post.image, origin), caption })
    if (!sent) {
      // A cover Telegram could not fetch should not cost the post: text with a link preview.
      format = 'text'
      sent = await telegramApi<SentMessage>('sendMessage', { ...common, text: caption, link_preview_options: { url, prefer_large_media: true } })
    }
    if (!sent)
      throw new Error('Telegram refused both sendPhoto and sendMessage')

    await markSent(key, { kind: 'blog', slug: post.slug, format, messageId: sent.message_id })
    await tellOwner(channel, sent.message_id, post.title, generated ? '' : 'Анонс — описание поста: модель не ответила.')
  }
  catch (err) {
    await release(key)
    reportServerEvent('WARNING', 'Channel post failed', { kind: 'telegram-channel', slug: post.slug, detail: String(err) })
    await sendTelegramMessage(`⚠️ Пост не ушёл в канал: <b>${escapeTelegramHtml(post.title)}</b>`)
  }
}

/**
 * Posts a TIL note, as video when its Short is public, else as text unless a
 * video is still on its way. Safe to call any number of times: the ledger
 * decides what, if anything, still has to go out. Throws when a send fails, so
 * the caller (the shorts bot, through the route) sees it and can call again.
 */
export async function announceNote(slug: string): Promise<NoteChannelAction> {
  const channel = channelId()
  if (!channel)
    return 'disabled'
  const note = await getNote(slug)
  if (!note)
    return 'missing'
  if (!note.published)
    return 'draft'

  const shortSnap = await getDb().collection('til_shorts').doc(slug).get()
  const short = (shortSnap.exists ? shortSnap.data() : {}) as { status?: string, telegramFileId?: unknown }
  const fileId = typeof short.telegramFileId === 'string' ? short.telegramFileId : ''
  const video = publicVideo(note)
  const origin = baseData.site.url
  const url = withUtm(`${origin}${note.path}`, 'til')
  const common = { chat_id: channel, parse_mode: 'HTML', disable_notification: isQuietHour(new Date()) }

  const mainKey = `til-${slug}`
  const main = await readLedger(mainKey)

  const send = async (key: string, method: string, payload: Record<string, unknown>, record: Record<string, unknown>): Promise<boolean> => {
    if (!await claim(key))
      return false
    try {
      const sent = await telegramApi<SentMessage>(method, { ...common, ...payload })
      if (!sent)
        throw new Error(`Telegram refused ${method}`)
      await markSent(key, { kind: 'til', slug, ...record, messageId: sent.message_id })
      await tellOwner(channel, sent.message_id, note.title)
      return true
    }
    catch (err) {
      await release(key)
      throw err
    }
  }

  if (video && fileId) {
    if (!main) {
      const ok = await send(mainKey, 'sendVideo', { video: fileId, caption: tilVideoCaption(note), supports_streaming: true, reply_markup: noteKeyboard(url) }, { format: 'video' })
      return ok ? 'video' : 'already'
    }
    if (main.status === 'sent' && main.format === 'text' && main.messageId) {
      const ok = await send(`${mainKey}-video`, 'sendVideo', {
        video: fileId,
        caption: `<b>${escapeTelegramHtml(note.title)}</b>\n\nThe video version of this note.`,
        supports_streaming: true,
        reply_parameters: { message_id: main.messageId, allow_sending_without_reply: true },
        reply_markup: noteKeyboard(url),
      }, { format: 'video' })
      return ok ? 'video-reply' : 'already'
    }
    return 'already'
  }

  if (main)
    return 'already'
  // A Short waiting in YouTube Studio, or one still being made: wait for it.
  if (note.youtube?.status === 'private' || SHORT_ACTIVE.has(short.status ?? ''))
    return 'waiting'
  const ok = await send(mainKey, 'sendMessage', {
    text: tilTextMessage(note, origin),
    link_preview_options: { is_disabled: true },
    // A public Short with no file_id (made before the bot kept one) still gets a link.
    reply_markup: noteKeyboard(url, video?.id),
  }, { format: 'text' })
  return ok ? 'text' : 'already'
}
