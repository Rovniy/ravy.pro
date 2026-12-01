import { createError, readBody, setResponseHeaders } from 'h3'
import { assertRateLimit, clientIdentity } from '~~/server/utils/rate-limit'
import { reportServerError } from '~~/server/utils/report-error'
import { openAiTextStream, requestUnslopStream } from '~~/server/utils/unslop'
import { validateUnslopRequest } from '~~/utils/slop'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

/**
 * POST /api/unslop: rewrites a text without the habits of AI prose.
 *
 * Free and anonymous, so two caps guard the OpenAI bill: 20 runs an hour per
 * IP, and 1,000 a day across everyone (a few cents each on gpt-5.5). The body is validated before either is
 * spent. The response is a plain-text stream of the rewrite; any failure before
 * the first byte is a normal JSON error with a status the page can show.
 */
export default defineEventHandler(async (event) => {
  const parsed = validateUnslopRequest(await readBody(event).catch(() => null))
  if (!parsed.ok)
    throw createError({ statusCode: 400, statusMessage: parsed.error })

  await assertRateLimit({ bucket: 'unslop', identity: clientIdentity(event), limit: 20, windowMs: HOUR })
  await assertRateLimit({ bucket: 'unslop-global', identity: 'all', limit: 1000, windowMs: DAY })

  const { openaiApiKey } = useRuntimeConfig(event)
  if (!openaiApiKey)
    throw createError({ statusCode: 503, statusMessage: 'The rewriter is not configured right now.' })

  let upstream: ReadableStream<Uint8Array>
  try {
    upstream = await requestUnslopStream(parsed.value, openaiApiKey)
  }
  catch (err) {
    reportServerError(err, { kind: 'unslop' })
    throw createError({ statusCode: 502, statusMessage: 'The rewrite service did not answer. Try again in a minute.' })
  }

  setResponseHeaders(event, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    // Tells any proxy on the way not to buffer the stream.
    'X-Accel-Buffering': 'no',
  })
  return openAiTextStream(upstream)
})
