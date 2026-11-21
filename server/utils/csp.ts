import { createHash } from 'node:crypto'

/*
 * The Content-Security-Policy of every HTML page, and the two rewrites the
 * policy needs to hold. Pure string work, so it can be tested without Nitro
 * (tests/unit/csp.util.test.ts); server/plugins/csp.ts applies it.
 *
 * The policy is hash-based with 'strict-dynamic': a script runs only if its
 * inline body is hashed in the policy, or if a script that already runs created
 * it. Hashes rather than nonces because most pages are prerendered or held by
 * the CDN, where a nonce would be a constant anyone can read.
 */

// Every <script> element, inline or external. One pass over all of them (and
// not a second regex for external ones) so that markup quoted inside an inline
// body is consumed as that body and never mistaken for a tag.
const SCRIPT_RX = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
const ATTR_RX = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
const EVENT_HANDLER_RX = /\son[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
// Types the browser executes. Anything else (ld+json, the Nuxt payload,
// importmap) is a data block, which CSP does not apply to.
const EXECUTABLE_TYPE_RX = /^(?:module|(?:text|application)\/(?:java|ecma)script)$/i

/**
 * Inline event handlers the policy lets run, by exact source text.
 *
 * @nuxt/image puts this `onerror` on every server-rendered <img>, so that an
 * image which fails before hydration can still report it to `@error` (the
 * fallbacks on project cards, album covers and the palette). A hash in the
 * policy turns 'unsafe-inline' off, so without this entry the browser logs one
 * violation per image. 'unsafe-hashes' allows only these exact strings.
 */
export const ALLOWED_INLINE_HANDLERS = [
  'this.setAttribute(\'data-error\', 1)',
]

type ScriptAttr = [name: string, value: string]

function sha256Source(text: string): string {
  return `'sha256-${createHash('sha256').update(text).digest('base64')}'`
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function parseAttrs(raw: string): ScriptAttr[] {
  return [...raw.matchAll(ATTR_RX)].map(m => [m[1]!.toLowerCase(), decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')])
}

function isExecutable(attrs: ScriptAttr[]): boolean {
  const type = attrs.find(([name]) => name === 'type')?.[1].trim()
  return !type || EXECUTABLE_TYPE_RX.test(type)
}

/**
 * The inline script that stands in for `<script src>`: it creates the same
 * element from JavaScript once the document is parsed.
 *
 * It waits for DOMContentLoaded because a script added from JavaScript is not
 * deferred the way a parser-inserted module is: it would run as soon as it is
 * fetched, possibly before `#__nuxt` and the payload at the end of <body>
 * exist. `async = false` keeps several of them in document order.
 */
export function externalScriptLoader(attrs: ScriptAttr[]): string {
  const kept = attrs.filter(([name]) => name !== 'defer')
  // `<` is escaped so no attribute value can close the <script> element.
  const data = JSON.stringify(kept).replace(/</g, '\\u003C')
  const ordered = kept.some(([name]) => name === 'async') ? '' : 's.async=false;'
  return `(function(d){var a=${data};function l(){var s=d.createElement("script");for(var i=0;i<a.length;i++)s.setAttribute(a[i][0],a[i][1]);${ordered}d.head.appendChild(s)}d.readyState==="loading"?d.addEventListener("DOMContentLoaded",l):l()})(document)`
}

/**
 * Replaces every `<script src>` in the markup with an inline loader.
 *
 * Under 'strict-dynamic' the browser ignores 'self' and every host, so a
 * `<script src>` written into the HTML is blocked unless it carries a nonce,
 * and that includes Nuxt's own entry bundle, which leaves the page as dead
 * server markup. A script created by a script that is already trusted is
 * allowed, and so is everything it imports. The loader is inline, so its hash
 * lands in the policy like any other inline script's.
 */
export function loadExternalScriptsDynamically(html: string): string {
  return html.replace(SCRIPT_RX, (tag, rawAttrs: string) => {
    const attrs = parseAttrs(rawAttrs)
    if (!attrs.some(([name]) => name === 'src') || !isExecutable(attrs))
      return tag
    return `<script>${externalScriptLoader(attrs)}</script>`
  })
}

/** Hash sources for every inline `<script>` body in the markup. */
export function collectInlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>()
  for (const [, rawAttrs, body] of html.matchAll(SCRIPT_RX)) {
    if (!body || !body.trim() || parseAttrs(rawAttrs!).some(([name]) => name === 'src'))
      continue
    hashes.add(sha256Source(body))
  }
  return [...hashes]
}

/** Hash sources for the allow-listed inline event handlers the markup uses. */
export function collectInlineHandlerHashes(html: string): string[] {
  const hashes = new Set<string>()
  for (const match of html.matchAll(EVENT_HANDLER_RX)) {
    const source = decodeEntities(match[1] ?? match[2] ?? '')
    if (ALLOWED_INLINE_HANDLERS.includes(source))
      hashes.add(sha256Source(source))
  }
  return [...hashes]
}

export function buildCsp(scriptHashes: string[], handlerHashes: string[] = []): string {
  // 'strict-dynamic' propagates trust from the hashed inline scripts (the
  // entry loader, GTM consent defaults, the Nuxt config) to any script they
  // load. 'unsafe-inline' and https: are fallbacks for browsers without
  // 'strict-dynamic'; every current browser ignores them once a hash is
  // present, so nothing may rely on them.
  const scriptSrc = [
    ...scriptHashes,
    // Hashes apply to event handler attributes only with 'unsafe-hashes'.
    ...(handlerHashes.length ? [`'unsafe-hashes'`, ...handlerHashes] : []),
    `'strict-dynamic'`,
    `'unsafe-inline'`,
    // Required to compile/instantiate WebAssembly (the Image Converter loads
    // lcms-wasm for ICC color management). Enables wasm only, not eval().
    `'wasm-unsafe-eval'`,
    'https:',
  ].join(' ')

  // frame-ancestors / report-uri / sandbox are ignored when CSP is delivered
  // via <meta>, so they live in routeRules HTTP headers (X-Frame-Options) and
  // are intentionally omitted here.
  // Firebase Auth opens an iframe on `<project>.firebaseapp.com/__/auth/iframe`
  // for OAuth flow, and `accounts.google.com` for the Google consent screen.
  // GTM frames itself in some configurations.
  // open.spotify.com and youtube-nocookie.com are the click-to-load players on
  // /music/** and /games/** (components/ui/EmbedFacade.vue).
  return [
    `default-src 'self'`,
    `script-src ${scriptSrc}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob: https:`,
    `font-src 'self' data:`,
    `connect-src 'self' https: wss:`,
    `frame-src https://www.googletagmanager.com https://*.firebaseapp.com https://accounts.google.com https://*.youtube.com https://www.youtube-nocookie.com https://open.spotify.com https://store.steampowered.com`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
  ].join('; ')
}

function htmlAttrEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
}

export function cspMetaTag(csp: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="${htmlAttrEscape(csp)}">`
}
