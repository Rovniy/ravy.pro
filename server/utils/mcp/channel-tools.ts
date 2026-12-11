import type { BlogToolContext } from './blog-tools'
import type { ToolDefinition } from './protocol'
import { ChannelInputError, DISCORD_CONTENT_MAX, MAX_PUBLISHES_PER_HOUR, TELEGRAM_CAPTION_MAX } from '~~/utils/channel-publish'
import { TELEGRAM_MAX_CHARS } from '~~/utils/telegram'
import { PublishError, publishToDiscord, publishToTelegram } from '../channel-publish'
import {
  beginMediaUpload,
  decodeBase64Media,
  finishMediaUpload,
  MediaIntakeError,
  PUBLIC_MEDIA_TYPES,
  storeMediaBytes,
  storeMediaFromUrl,
} from '../public-media'
import { assertRateLimit } from '../rate-limit'
import { jsonResult, ToolInputError } from './protocol'

/**
 * Tools that publish outside the site: a post to the owner's Telegram channel,
 * a message to the owner's Discord channel, and media files with a public
 * link for the Instagram and LinkedIn APIs. Served by the same /mcp endpoint,
 * so the same OAuth token and the same `studio` grant are required.
 *
 * Neither send tool takes a destination. The channel and the webhook are
 * server config, and an argument that tries to set one is refused by name
 * rather than ignored, so the model learns it cannot.
 */

const MEDIA_UPLOADS_PER_HOUR = 60

function assertKnownArgs(args: Record<string, unknown>, allowed: string[]): void {
  const extra = Object.keys(args).filter(key => !allowed.includes(key))
  if (extra.length)
    throw new ToolInputError(`Unknown argument(s): ${extra.join(', ')}. Allowed: ${allowed.join(', ')}. The destination is fixed on the server and cannot be chosen per call.`)
}

/** The errors these modules raise for the model to read become isError results. */
async function asToolErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  }
  catch (err) {
    if (err instanceof ChannelInputError || err instanceof PublishError || err instanceof MediaIntakeError)
      throw new ToolInputError(err.message)
    throw err
  }
}

async function mediaRateLimit(email: string): Promise<void> {
  try {
    await assertRateLimit({ bucket: 'public-media', identity: email, limit: MEDIA_UPLOADS_PER_HOUR, windowMs: 60 * 60 * 1000 })
  }
  catch {
    // The only throw is the 429 — the store itself fails open.
    throw new ToolInputError(`Upload limit reached (${MEDIA_UPLOADS_PER_HOUR} files per hour). Try again later.`)
  }
}

const MEDIA_RESULT_NOTE = 'url is a direct, public link to the file itself (not a page). Anyone with the link can open it, and it never expires.'

const TELEGRAM_ARGS = ['text', 'format', 'image_url', 'video_url', 'disable_preview']
const DISCORD_ARGS = ['content', 'image_url', 'embed_title', 'embed_url']

export const channelTools: ToolDefinition<BlogToolContext>[] = [
  {
    name: 'send_telegram_message',
    title: 'Post to the Telegram channel',
    description: `Publishes a post to the site owner's public Telegram channel right away. Subscribers see it at once; there is no draft and no undo here. Only call it when the user asked for this post. The channel is fixed on the server. At most ${MAX_PUBLISHES_PER_HOUR} posts per hour. Returns message_id and the post's url.`,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: `The post. Up to ${TELEGRAM_MAX_CHARS} characters, or ${TELEGRAM_CAPTION_MAX} with image_url or video_url (it becomes the caption).` },
        format: { type: 'string', enum: ['markdown', 'html'], default: 'markdown', description: 'markdown: **bold**, _italic_, `code`, [links](https://…), fenced code, "- " lists, # headings (shown bold). html: Telegram HTML (b, i, u, s, a href, code, pre, blockquote, tg-spoiler); escape <, > and & elsewhere.' },
        image_url: { type: 'string', description: 'Public https URL of a photo (JPEG, PNG or WebP, up to 5 MB). Telegram downloads it itself.' },
        video_url: { type: 'string', description: 'Public https URL of an MP4 video, up to 20 MB (Telegram\'s limit for files sent by URL).' },
        disable_preview: { type: 'boolean', default: false, description: 'Turn off the link preview of a text post.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async handler(args, ctx) {
      assertKnownArgs(args, TELEGRAM_ARGS)
      const sent = await asToolErrors(() => publishToTelegram(args, ctx))
      return jsonResult({
        message_id: sent.messageId,
        url: sent.url,
        silent: sent.silent,
        remaining_this_hour: sent.remainingThisHour,
        note: sent.silent ? 'Posted without a notification sound (23:00–09:00 Moscow time).' : 'Posted.',
      })
    },
  },
  {
    name: 'send_discord_message',
    title: 'Post to the Discord channel',
    description: `Posts a message to the site owner's Discord channel through its webhook, right away. Only call it when the user asked for this message. The channel is fixed on the server. Mentions such as @everyone are shown but never ping anyone. At most ${MAX_PUBLISHES_PER_HOUR} posts per hour. Returns the message id.`,
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: `The message, in Discord markdown. Up to ${DISCORD_CONTENT_MAX} characters.` },
        image_url: { type: 'string', description: 'Public https URL of an image to show in an embed under the message.' },
        embed_title: { type: 'string', description: 'Title of the embed (up to 256 characters).' },
        embed_url: { type: 'string', description: 'https URL the embed title links to. Needs embed_title.' },
      },
      required: ['content'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async handler(args, ctx) {
      assertKnownArgs(args, DISCORD_ARGS)
      const sent = await asToolErrors(() => publishToDiscord(args, ctx))
      return jsonResult({ id: sent.id, channel_id: sent.channelId, remaining_this_hour: sent.remainingThisHour })
    },
  },
  {
    name: 'upload_media',
    title: 'Upload public media',
    description: 'Stores an image (JPEG, PNG, WebP, GIF) or an MP4 video and returns a direct public https link to the file, for APIs that fetch media by URL (Instagram, LinkedIn). Pass a public https url (the server downloads it, up to 200 MB) or data_base64 (up to 10 MB). For a file on your disk, use start_media_upload instead. The file is stored as is; Instagram accepts only JPEG images. Not for blog posts: use upload_image there.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public https:// URL of the file to fetch. Up to 200 MB.' },
        data_base64: { type: 'string', description: 'The file bytes, base64-encoded (a data: URL is accepted too). Up to 10 MB.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async handler(args, ctx) {
      const url = typeof args.url === 'string' ? args.url.trim() : ''
      const data = typeof args.data_base64 === 'string' ? args.data_base64 : ''
      if (!url === !data)
        throw new ToolInputError('Pass exactly one of url or data_base64.')
      await mediaRateLimit(ctx.email)
      const media = await asToolErrors(() => url ? storeMediaFromUrl(url) : storeMediaBytes(decodeBase64Media(data)))
      return jsonResult({ url: media.url, id: media.id, content_type: media.contentType, bytes: media.bytes, note: MEDIA_RESULT_NOTE })
    },
  },
  {
    name: 'start_media_upload',
    title: 'Start a direct media upload',
    description: 'For a local file up to 200 MB (an image or MP4) that should get a public link. Returns upload_url: PUT the file bytes there in one request, e.g. curl --upload-file ./clip.mp4 "<upload_url>". Then call finish_media_upload with upload_id to check the file and get its public link. The upload_url is valid for a week and can write only this one file.',
    inputSchema: {
      type: 'object',
      properties: {
        content_type: { type: 'string', enum: Object.keys(PUBLIC_MEDIA_TYPES), description: 'The file type. The bytes are checked against it at finish_media_upload.' },
        size_bytes: { type: 'integer', minimum: 1, maximum: 200 * 1024 * 1024, description: 'File size in bytes.' },
      },
      required: ['content_type', 'size_bytes'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async handler(args, ctx) {
      await mediaRateLimit(ctx.email)
      const upload = await asToolErrors(() => beginMediaUpload(String(args.content_type ?? ''), Number(args.size_bytes)))
      return jsonResult({
        upload_id: upload.id,
        upload_url: upload.uploadUrl,
        method: 'PUT',
        example: `curl --fail --upload-file <path-to-file> "${upload.uploadUrl}"`,
        next: 'After the PUT has finished, call finish_media_upload with this upload_id.',
      })
    },
  },
  {
    name: 'finish_media_upload',
    title: 'Finish a direct media upload',
    description: 'Checks a file PUT to the upload_url from start_media_upload (type and size) and returns its direct public https link. A file that fails the check is deleted. Safe to call again: it returns the same link.',
    inputSchema: {
      type: 'object',
      properties: {
        upload_id: { type: 'string', description: 'The upload_id start_media_upload returned.' },
      },
      required: ['upload_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async handler(args) {
      const media = await asToolErrors(() => finishMediaUpload(String(args.upload_id ?? '').trim()))
      return jsonResult({ url: media.url, id: media.id, content_type: media.contentType, bytes: media.bytes, note: MEDIA_RESULT_NOTE })
    },
  },
]

export const CHANNEL_MCP_INSTRUCTIONS = `Posting to the owner's channels (send_telegram_message, send_discord_message):
- A post goes out at once to a public channel: no draft, no edit, no delete through this server. Post only what the user asked to post; if they did not give the exact text, show yours and get a yes first.
- At most ${MAX_PUBLISHES_PER_HOUR} posts per hour per channel. If a call reports an unclear outcome, look at the channel before retrying, or the post may appear twice.
- Telegram: markdown by default (or format "html"). With image_url or video_url the text is a caption, ${TELEGRAM_CAPTION_MAX} characters at most. Telegram fetches media by URL itself: photos up to 5 MB, videos up to 20 MB.
- Discord: up to ${DISCORD_CONTENT_MAX} characters of Discord markdown; mentions never ping.

Media with a public link (upload_media, start_media_upload, finish_media_upload):
- For APIs that take a media URL (Instagram, LinkedIn). Returns a direct https link to the file. The link is public and permanent, so never upload anything private.
- A file at a public URL, or small base64: upload_media. A file on disk: start_media_upload, PUT it to upload_url, then finish_media_upload.
- Instagram takes only JPEG images and MP4 video.`
