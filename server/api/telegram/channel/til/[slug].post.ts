import { reportServerEvent } from '~~/server/utils/report-error'
import { safeEqual } from '~~/server/utils/telegram'
import { announceNote } from '~~/server/utils/telegram-channel'
import { isValidSlug } from '~~/utils/blog-post'

/**
 * Called by the shorts bot (repo shorts-bot) when a note's Short changes
 * fate: it went public, was deleted, or failed to render. The bot sends no
 * content, only the slug; everything is read from Firestore and
 * `announceNote` decides whether the note goes to the channel as video, as
 * text, as a video reply, or not at all, so a repeated call is harmless.
 *
 * Auth: `Authorization: Bearer <NUXT_CHANNEL_HOOK_SECRET>` (Secret Manager
 * `RAVY_CHANNEL_HOOK_SECRET`, shared with the bot), compared in constant time.
 */
export default defineEventHandler(async (event) => {
  const { channelHookSecret: secret } = useRuntimeConfig()
  const header = getRequestHeader(event, 'authorization') ?? ''
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!secret || !given || !safeEqual(given, String(secret)))
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })

  const slug = getRouterParam(event, 'slug') ?? ''
  if (!isValidSlug(slug))
    throw createError({ statusCode: 404, statusMessage: 'Note not found' })

  let action
  try {
    action = await announceNote(slug)
  }
  catch (err) {
    reportServerEvent('ERROR', 'Channel note post failed', { kind: 'telegram-channel', slug, detail: String(err) })
    throw createError({ statusCode: 502, statusMessage: 'Telegram send failed' })
  }
  if (action === 'missing')
    throw createError({ statusCode: 404, statusMessage: 'Note not found' })
  if (action === 'draft')
    throw createError({ statusCode: 409, statusMessage: 'Note is a draft' })
  return { ok: true, action }
})
