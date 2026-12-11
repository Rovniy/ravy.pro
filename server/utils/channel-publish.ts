import type { PublishChannel } from '~~/utils/channel-publish'
import {
  buildDiscordRequest,
  buildTelegramRequest,
  describeDiscordFailure,
  describeTelegramFailure,
  dropPublishSlot,
  isDiscordWebhookUrl,
  MAX_PUBLISHES_PER_HOUR,
  publicationExcerpt,
  redactSecrets,
  takePublishSlot,
  telegramPostUrl,
} from '~~/utils/channel-publish'
import { getDb } from './firebase-admin'
import { reportServerEvent } from './report-error'

/**
 * Posts to the owner's Telegram channel and Discord channel for the MCP tools
 * `send_telegram_message` and `send_discord_message`
 * (server/utils/mcp/channel-tools.ts).
 *
 * - **Destination from config only.** The bot token and channel are
 *   `NUXT_TELEGRAM_BOT_TOKEN` / `NUXT_TELEGRAM_CHANNEL_ID` (the same bot and
 *   channel as the automatic announcements in telegram-channel.ts), the
 *   webhook is `NUXT_DISCORD_WEBHOOK_URL`. No tool argument reaches them.
 * - **Secrets stay out of output.** Every string that leaves this module (tool
 *   errors, log details) goes through `redactSecrets` with the token or the
 *   webhook URL, and no message is built from them in the first place.
 * - **10 posts per hour per channel**, a sliding window in
 *   `channel_publish_limits/{channel}`. The slot is taken before the call and
 *   given back when the call certainly failed. If Firestore cannot answer,
 *   nothing is posted: unlike `assertRateLimit`, this fails closed, since the
 *   limit is what stops a looping model from flooding a public channel.
 * - **Every post is logged** to Cloud Logging and to
 *   `channel_publications/{channel}-{id}`: time, channel, the first 100
 *   characters of the text and the message id.
 * - When the outcome is unknown (timeout, network error), the slot is kept and
 *   the model is told to look at the channel before retrying, so a slow answer
 *   does not turn into a duplicate post.
 */

const LIMITS = 'channel_publish_limits'
const LOG = 'channel_publications'

const LABEL: Record<PublishChannel, string> = { telegram: 'Telegram', discord: 'Discord' }

/** A failure to tell the model about. Its message is safe to show: no secret is ever put in it. */
export class PublishError extends Error {}

export interface PublishContext {
  email: string
  origin: string
}

export interface TelegramPublished {
  messageId: number
  url: string | null
  silent: boolean
  remainingThisHour: number
}

export interface DiscordPublished {
  id: string
  channelId: string | null
  remainingThisHour: number
}

function telegramTarget(): { token: string, chat: string } {
  const { telegramBotToken, telegramChannelId } = useRuntimeConfig()
  const missing = [!telegramBotToken && 'NUXT_TELEGRAM_BOT_TOKEN', !telegramChannelId && 'NUXT_TELEGRAM_CHANNEL_ID'].filter(Boolean)
  if (missing.length)
    throw new PublishError(`Telegram posting is not configured on the server: set ${missing.join(' and ')}.`)
  return { token: String(telegramBotToken), chat: String(telegramChannelId) }
}

function discordWebhook(): string {
  const { discordWebhookUrl } = useRuntimeConfig()
  const url = String(discordWebhookUrl ?? '').trim()
  if (!url)
    throw new PublishError('Discord posting is not configured on the server: set NUXT_DISCORD_WEBHOOK_URL.')
  if (!isDiscordWebhookUrl(url))
    throw new PublishError('NUXT_DISCORD_WEBHOOK_URL is set, but it is not a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>).')
  return url
}

/** Takes one of the channel's hourly slots. Returns the slot and how many are left. */
async function reserveSlot(channel: PublishChannel): Promise<{ slot: number, remaining: number }> {
  const db = getDb()
  const ref = db.collection(LIMITS).doc(channel)
  const now = Date.now()
  let decision
  try {
    decision = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      const result = takePublishSlot(snap.exists ? snap.data()?.slots : [], now)
      if (result.ok)
        tx.set(ref, { slots: result.slots, updatedAt: new Date(now).toISOString() })
      return result
    })
  }
  catch (err) {
    reportServerEvent('WARNING', 'Channel post limit check failed', { kind: 'channel-publish', channel, detail: String(err) })
    throw new PublishError('Could not check the hourly posting limit: the database did not answer. Nothing was posted; try again in a minute.')
  }
  if (!decision.ok) {
    const at = new Date(decision.retryAt!)
    const minutes = Math.max(1, Math.ceil((decision.retryAt! - now) / 60_000))
    throw new PublishError(`The ${LABEL[channel]} limit of ${MAX_PUBLISHES_PER_HOUR} posts per hour is reached. Nothing was posted. The next post is possible at ${at.toISOString()} (in about ${minutes} min).`)
  }
  return { slot: now, remaining: MAX_PUBLISHES_PER_HOUR - decision.slots.length }
}

async function releaseSlot(channel: PublishChannel, slot: number): Promise<void> {
  const db = getDb()
  const ref = db.collection(LIMITS).doc(channel)
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      if (snap.exists)
        tx.set(ref, { ...snap.data(), slots: dropPublishSlot(snap.data()?.slots, slot) })
    })
  }
  catch (err) {
    reportServerEvent('WARNING', 'Channel post slot not released', { kind: 'channel-publish', channel, detail: String(err) })
  }
}

async function logPublication(channel: PublishChannel, text: string, resultId: string, url: string | null, by: string): Promise<void> {
  const record = { at: new Date().toISOString(), channel, text: publicationExcerpt(text), resultId, url }
  reportServerEvent('INFO', 'Channel post published', { kind: 'channel-publish', ...record })
  try {
    await getDb().collection(LOG).doc(`${channel}-${resultId}`).set({ ...record, by })
  }
  catch (err) {
    // The post is out; a lost log entry must not make it look like a failure.
    reportServerEvent('WARNING', 'Channel post log write failed', { kind: 'channel-publish', channel, resultId, detail: String(err) })
  }
}

interface CallOutcome {
  /** null when no response arrived (timeout, network error). */
  res: Response | null
  body: Record<string, unknown>
}

async function callApi(url: string, payload: Record<string, unknown>, timeoutMs: number, secrets: string[], channel: PublishChannel): Promise<CallOutcome> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
  }
  catch (err) {
    reportServerEvent('WARNING', 'Channel post outcome unknown', { kind: 'channel-publish', channel, detail: redactSecrets(String(err), secrets) })
    return { res: null, body: {} }
  }
  const body = await res.json().catch(() => null) as Record<string, unknown> | null
  return { res, body: body && typeof body === 'object' ? body : {} }
}

function unknownOutcome(channel: PublishChannel): PublishError {
  return new PublishError(`No clear answer from ${LABEL[channel]} (timeout or network error). The post may have gone out: check the channel before trying again.`)
}

export async function publishToTelegram(input: Record<string, unknown>, ctx: PublishContext): Promise<TelegramPublished> {
  const request = buildTelegramRequest(input, ctx.origin, new Date())
  const { token, chat } = telegramTarget()
  const secrets = [token]
  const { slot, remaining } = await reserveSlot('telegram')

  // Telegram downloads the media before it answers, so give it longer.
  const { res, body } = await callApi(`https://api.telegram.org/bot${token}/${request.method}`, { ...request.payload, chat_id: chat }, request.media ? 60_000 : 20_000, secrets, 'telegram')
  const result = body.result as { message_id?: unknown, chat?: { username?: unknown, id?: unknown } } | undefined
  if (res?.ok && body.ok === true && typeof result?.message_id === 'number') {
    const url = telegramPostUrl(result.chat, chat, result.message_id)
    await logPublication('telegram', String(input.text), String(result.message_id), url, ctx.email)
    return { messageId: result.message_id, url, silent: request.payload.disable_notification === true, remainingThisHour: remaining }
  }
  // No response, or a 2xx we could not read: it may be out, keep the slot.
  if (!res || res.ok)
    throw unknownOutcome('telegram')

  const parameters = body.parameters as { retry_after?: unknown } | undefined
  const failure = describeTelegramFailure(res.status, redactSecrets(String(body.description ?? ''), secrets), parameters?.retry_after)
  if (failure.kind !== 'server')
    await releaseSlot('telegram', slot)
  reportServerEvent(failure.kind === 'input' ? 'INFO' : 'WARNING', 'Telegram refused a channel post', { kind: 'channel-publish', channel: 'telegram', status: res.status, detail: failure.message })
  throw new PublishError(failure.message)
}

export async function publishToDiscord(input: Record<string, unknown>, ctx: PublishContext): Promise<DiscordPublished> {
  const payload = buildDiscordRequest(input)
  const webhook = discordWebhook()
  const secrets = [webhook, webhook.split('/').pop()!]
  const { slot, remaining } = await reserveSlot('discord')

  // wait=true makes Discord answer with the created message, and so its id.
  const { res, body } = await callApi(`${webhook}?wait=true`, payload, 20_000, secrets, 'discord')
  if (res?.ok && typeof body.id === 'string') {
    await logPublication('discord', String(input.content), body.id, null, ctx.email)
    return { id: body.id, channelId: typeof body.channel_id === 'string' ? body.channel_id : null, remainingThisHour: remaining }
  }
  if (!res || res.ok)
    throw unknownOutcome('discord')

  const failure = describeDiscordFailure(res.status, body)
  if (failure.kind !== 'server')
    await releaseSlot('discord', slot)
  const message = redactSecrets(failure.message, secrets)
  reportServerEvent(failure.kind === 'input' ? 'INFO' : 'WARNING', 'Discord refused a channel post', { kind: 'channel-publish', channel: 'discord', status: res.status, detail: message })
  throw new PublishError(message)
}
