import type { File, FileMetadata } from '@google-cloud/storage'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { nanoid } from 'nanoid'
import { getMediaBucket } from './blog-media'
import { ImageIntakeError, openPublicUrl, sniffImageType } from './mcp/images'

/**
 * Public media for other platforms: the MCP tools `upload_media`,
 * `start_media_upload` and `finish_media_upload` (server/utils/mcp/channel-tools.ts).
 *
 * Unlike blog images, these files are meant to be handed to someone else's
 * API: Instagram's content publishing fetches `image_url` / `video_url`
 * itself, and a LinkedIn client downloads the file and re-uploads it. So:
 *
 * - **Served by Firebase Storage, not by this site.** Each object gets a
 *   Firebase download token, and the link is
 *   `firebasestorage.googleapis.com/v0/b/<bucket>/o/public-media%2F<id>?alt=media&token=<uuid>`:
 *   the raw bytes with their content type, Content-Length and Range support.
 *   Going through a Nitro route instead would put a 200 MB video through
 *   Cloud Run, whose HTTP/1 responses stop at 32 MiB unless streamed, on an
 *   instance with 1 GiB of memory.
 * - **No listing.** `storage.rules` stays deny-all and the bucket is not
 *   public, so neither the Firebase API nor the GCS API lists anything; a file
 *   is reachable only by its URL, which carries a random 21-character name
 *   and a random token.
 * - **Images and MP4 only, checked by magic bytes**, never by the declared
 *   type. SVG and HTML cannot get in. The bytes are stored as they are: no
 *   WebP conversion, since Instagram accepts only JPEG.
 * - **Up to 200 MB.** A request to this site is capped at 32 MiB by Cloud Run,
 *   so a large file never travels through the MCP call: either the server
 *   streams it from a public URL straight into Storage, or the client PUTs it
 *   to a resumable upload session (`start_media_upload`) and
 *   `finish_media_upload` checks it before it gets its public token.
 */

export const PUBLIC_MEDIA_PREFIX = 'public-media'
export const MAX_PUBLIC_MEDIA_BYTES = 200 * 1024 * 1024
/** base64 travels inside the MCP request, which the route caps at 16 MB. */
export const MAX_INLINE_MEDIA_BYTES = 10 * 1024 * 1024

/** What may be stored, with the extension the object gets. */
export const PUBLIC_MEDIA_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
}

/** ISO base media major brands of an MP4 (not QuickTime "qt  ", not HEIF or AVIF images). */
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso8', 'iso9', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'dash', 'mmp4', 'MSNV', 'f4v '])
const SNIFF_BYTES = 32
const URL_IMPORT_TIMEOUT_MS = 120_000
const CACHE_CONTROL = 'public, max-age=31536000, immutable'
const MB = 1024 * 1024

export class MediaIntakeError extends Error {}

export interface StoredPublicMedia {
  id: string
  url: string
  contentType: string
  bytes: number
}

/** Magic bytes → one of PUBLIC_MEDIA_TYPES, or null. */
export function sniffMediaType(bytes: Uint8Array): string | null {
  const image = sniffImageType(bytes)
  if (image)
    return PUBLIC_MEDIA_TYPES[image] ? image : null
  if (bytes.length >= 12) {
    const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to))
    if (ascii(4, 8) === 'ftyp' && MP4_BRANDS.has(ascii(8, 12)))
      return 'video/mp4'
  }
  return null
}

/** `<21 random chars>.<ext>`: the only shape an upload id can have. */
export function isPublicMediaId(id: string): boolean {
  return /^[\w-]{21}\.(?:jpg|png|webp|gif|mp4)$/.test(id)
}

export function publicMediaUrl(bucket: string, id: string, token: string): string {
  const object = encodeURIComponent(`${PUBLIC_MEDIA_PREFIX}/${id}`)
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${object}?alt=media&token=${token}`
}

export function decodeBase64Media(data: string): Buffer {
  // Accept a data: URL as well as bare base64 — models produce both.
  const stripped = data.replace(/^data:[^;,]+;base64,/, '').replace(/\s+/g, '')
  if (!stripped || !/^[A-Z0-9+/]+=*$/i.test(stripped))
    throw new MediaIntakeError('data_base64 is not valid base64.')
  if (Math.floor(stripped.length * 3 / 4) > MAX_INLINE_MEDIA_BYTES)
    throw new MediaIntakeError('data_base64 takes files up to 10 MB. For a bigger file pass url, or use start_media_upload.')
  return Buffer.from(stripped, 'base64')
}

function unsupported(): MediaIntakeError {
  return new MediaIntakeError('Unsupported file: send a JPEG, PNG, WebP or GIF image, or an MP4 video.')
}

function tooLarge(cap: number): MediaIntakeError {
  return new MediaIntakeError(`The file is larger than ${Math.round(cap / MB)} MB.`)
}

function objectFor(contentType: string): { id: string, file: File } {
  const id = `${nanoid(21)}.${PUBLIC_MEDIA_TYPES[contentType]}`
  return { id, file: getMediaBucket().file(`${PUBLIC_MEDIA_PREFIX}/${id}`) }
}

function objectMetadata(contentType: string, token: string): FileMetadata {
  return { contentType, cacheControl: CACHE_CONTROL, metadata: { firebaseStorageDownloadTokens: token } }
}

function stored(id: string, token: string, contentType: string, bytes: number): StoredPublicMedia {
  return { id, url: publicMediaUrl(getMediaBucket().name, id, token), contentType, bytes }
}

/** Stores bytes already in memory (the base64 path). */
export async function storeMediaBytes(bytes: Buffer): Promise<StoredPublicMedia> {
  if (!bytes.length)
    throw new MediaIntakeError('The file is empty.')
  if (bytes.length > MAX_PUBLIC_MEDIA_BYTES)
    throw tooLarge(MAX_PUBLIC_MEDIA_BYTES)
  const type = sniffMediaType(bytes)
  if (!type)
    throw unsupported()
  const { id, file } = objectFor(type)
  const token = randomUUID()
  await file.save(bytes, { resumable: false, metadata: objectMetadata(type, token), preconditionOpts: { ifGenerationMatch: 0 } })
  return stored(id, token, type, bytes.length)
}

/**
 * Streams a public URL into Storage without holding the file in memory. The
 * type is sniffed from the first bytes before anything is written, and the
 * cap is counted while the body streams, so a server that lies about (or
 * omits) Content-Length cannot push past it. A failed or oversized transfer
 * leaves no object behind.
 */
export async function storeMediaFromUrl(rawUrl: string, cap = MAX_PUBLIC_MEDIA_BYTES): Promise<StoredPublicMedia> {
  let res: Response
  try {
    res = await openPublicUrl(rawUrl, { accept: 'image/*,video/mp4', timeoutMs: URL_IMPORT_TIMEOUT_MS })
  }
  catch (err) {
    if (err instanceof ImageIntakeError)
      throw new MediaIntakeError(err.message)
    throw new MediaIntakeError('Could not download the file from that URL (network error or timeout).')
  }
  if (Number(res.headers.get('content-length') ?? 0) > cap) {
    await res.body?.cancel().catch(() => {})
    throw tooLarge(cap)
  }
  if (!res.body)
    throw unsupported()

  const reader = res.body.getReader()
  // A broken download is the remote side's fault, not a server error: say so.
  const read = () => reader.read().catch(() => {
    throw new MediaIntakeError(`The download broke off part-way (network error, or over the ${URL_IMPORT_TIMEOUT_MS / 1000}-second limit). Nothing was stored.`)
  })
  const head: Buffer[] = []
  let headBytes = 0
  while (headBytes < SNIFF_BYTES) {
    const { done, value } = await read()
    if (done)
      break
    head.push(Buffer.from(value))
    headBytes += value.byteLength
  }
  const first = Buffer.concat(head)
  const type = sniffMediaType(first)
  if (!type) {
    await reader.cancel().catch(() => {})
    throw unsupported()
  }

  const { id, file } = objectFor(type)
  const token = randomUUID()
  let total = 0
  async function* body(): AsyncGenerator<Buffer> {
    let chunk: Buffer | null = first
    while (chunk) {
      total += chunk.length
      if (total > cap)
        throw tooLarge(cap)
      yield chunk
      const { done, value } = await read()
      chunk = done ? null : Buffer.from(value)
    }
  }
  try {
    await pipeline(
      Readable.from(body(), { objectMode: false }),
      file.createWriteStream({ metadata: objectMetadata(type, token), preconditionOpts: { ifGenerationMatch: 0 } }),
    )
  }
  catch (err) {
    await reader.cancel().catch(() => {})
    await file.delete({ ignoreNotFound: true }).catch(() => {})
    throw err
  }
  return stored(id, token, type, total)
}

/**
 * Opens a resumable upload session for a file on the client's disk. The
 * session URI lets its holder write this one object and nothing else, for up
 * to a week; the object has no download token until `finishMediaUpload`
 * has checked it, so until then nobody can read it.
 */
export async function beginMediaUpload(contentType: string, size: number): Promise<{ id: string, uploadUrl: string }> {
  if (!PUBLIC_MEDIA_TYPES[contentType])
    throw new MediaIntakeError(`content_type must be one of: ${Object.keys(PUBLIC_MEDIA_TYPES).join(', ')}.`)
  if (!Number.isInteger(size) || size <= 0)
    throw new MediaIntakeError('size_bytes must be the file size in bytes.')
  if (size > MAX_PUBLIC_MEDIA_BYTES)
    throw tooLarge(MAX_PUBLIC_MEDIA_BYTES)
  const { id, file } = objectFor(contentType)
  const [uploadUrl] = await file.createResumableUpload({
    metadata: { contentType, cacheControl: CACHE_CONTROL },
    preconditionOpts: { ifGenerationMatch: 0 },
  })
  return { id, uploadUrl }
}

function errorCode(err: unknown): number | undefined {
  return (err as { code?: number }).code
}

async function readMetadata(file: File): Promise<FileMetadata | null> {
  try {
    const [meta] = await file.getMetadata()
    return meta
  }
  catch (err) {
    if (errorCode(err) === 404)
      return null
    throw err
  }
}

function tokenOf(meta: FileMetadata): string {
  return String(meta.metadata?.firebaseStorageDownloadTokens ?? '').split(',')[0] ?? ''
}

/**
 * Checks a finished direct upload and makes it public. The bytes must be the
 * type declared at `beginMediaUpload` and within the size cap; anything else
 * is deleted. Calling it again returns the same link.
 */
export async function finishMediaUpload(id: string): Promise<StoredPublicMedia> {
  if (!isPublicMediaId(id))
    throw new MediaIntakeError('upload_id is not one that start_media_upload returned.')
  const file = getMediaBucket().file(`${PUBLIC_MEDIA_PREFIX}/${id}`)
  const meta = await readMetadata(file)
  if (!meta)
    throw new MediaIntakeError('Nothing has been uploaded under this upload_id yet. PUT the whole file to upload_url first, then call finish_media_upload.')

  const declared = String(meta.contentType ?? '')
  const size = Number(meta.size ?? 0)
  const existing = tokenOf(meta)
  if (existing)
    return stored(id, existing, declared, size)

  const reject = async (message: string): Promise<never> => {
    await file.delete({ ignoreNotFound: true }).catch(() => {})
    throw new MediaIntakeError(`${message} The upload was deleted; start again.`)
  }
  if (!size)
    return reject('The uploaded file is empty.')
  if (size > MAX_PUBLIC_MEDIA_BYTES)
    return reject(`The uploaded file is larger than ${MAX_PUBLIC_MEDIA_BYTES / MB} MB.`)
  const [head] = await file.download({ start: 0, end: SNIFF_BYTES - 1 })
  const type = sniffMediaType(head)
  if (type !== declared)
    return reject(`The uploaded bytes are not a ${declared} file.`)

  const token = randomUUID()
  try {
    // Only if nobody changed the object since it was read: two finish calls
    // racing must not hand out two links, one of which would stop working.
    await file.setMetadata({ metadata: { firebaseStorageDownloadTokens: token } }, { ifMetagenerationMatch: meta.metageneration })
  }
  catch (err) {
    if (errorCode(err) !== 412)
      throw err
    const again = await readMetadata(file)
    const winner = again ? tokenOf(again) : ''
    if (!winner)
      throw err
    return stored(id, winner, declared, size)
  }
  return stored(id, token, declared, size)
}
