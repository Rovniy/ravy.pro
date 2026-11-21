import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ALLOWED_INLINE_HANDLERS,
  buildCsp,
  collectInlineHandlerHashes,
  collectInlineScriptHashes,
  cspMetaTag,
  externalScriptLoader,
  loadExternalScriptsDynamically,
} from '~~/server/utils/csp'

/*
 * The policy is hash-based with 'strict-dynamic', and under 'strict-dynamic' a
 * `<script src>` written into the HTML is blocked: 'self' and hosts are
 * ignored. Nuxt's entry bundle is exactly such a tag, so the policy once
 * blocked the whole client app on every page in production while the server
 * markup still looked fine. These tests pin the rewrite that prevents it.
 */

const ENTRY = '<script type="module" src="/_nuxt/entry.js" crossorigin></script>'
const NUXT_IMG = '<img onerror="this.setAttribute(&#39;data-error&#39;, 1)" src="/_ipx/a.webp">'
const PAGE = [
  '<head><script>window.dataLayer=[]</script>',
  ENTRY,
  '<script type="application/ld+json">{"@type":"WebSite"}</script></head>',
  `<body><div id="__nuxt">${NUXT_IMG}</div>`,
  '<script>window.__NUXT__={}</script>',
  '<script type="application/json" id="__NUXT_DATA__">[1]</script></body>',
].join('')

function sha256(text: string): string {
  return `'sha256-${createHash('sha256').update(text).digest('base64')}'`
}

function scripts(html: string): { attrs: string, body: string }[] {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(m => ({ attrs: m[1]!, body: m[2]! }))
}

interface FakeScript { attrs: Record<string, string>, async?: boolean }

// Runs a loader against a stand-in document and reports what it appended.
function runLoader(loader: string, readyState: 'loading' | 'interactive') {
  const appended: FakeScript[] = []
  const listeners: Record<string, () => void> = {}
  const document = {
    readyState,
    createElement: (): FakeScript & { setAttribute: (name: string, value: string) => void } => {
      const el: FakeScript = { attrs: {} }
      return Object.assign(el, {
        setAttribute: (name: string, value: string) => {
          el.attrs[name] = value
        },
      })
    },
    addEventListener: (name: string, cb: () => void) => { listeners[name] = cb },
    head: { appendChild: (el: FakeScript) => { appended.push(el) } },
  }
  // eslint-disable-next-line no-new-func
  new Function('document', loader)(document)
  return { appended, listeners }
}

describe('loadExternalScriptsDynamically', () => {
  const rewritten = loadExternalScriptsDynamically(PAGE)

  it('leaves no parser-inserted <script src> behind', () => {
    expect(scripts(rewritten).filter(s => /\bsrc\s*=/.test(s.attrs))).toEqual([])
    expect(rewritten).toContain('"/_nuxt/entry.js"')
  })

  it('hashes the loader it wrote, so the policy trusts it', () => {
    const csp = buildCsp(collectInlineScriptHashes(rewritten))
    const executable = scripts(rewritten).filter(s => !/type=/.test(s.attrs))
    expect(executable).toHaveLength(3)
    for (const { body } of executable)
      expect(csp).toContain(sha256(body))
  })

  it('does not touch inline scripts or data blocks', () => {
    expect(rewritten).toContain('<script>window.dataLayer=[]</script>')
    expect(rewritten).toContain('<script type="application/ld+json">{"@type":"WebSite"}</script>')
    expect(rewritten).toContain('<script type="application/json" id="__NUXT_DATA__">[1]</script>')
  })

  it('ignores a script tag that is only text inside an inline script', () => {
    const html = '<script>var t = \'<script src="/x.js">\'</script>'
    expect(loadExternalScriptsDynamically(html)).toBe(html)
  })

  it('leaves a non-script type with src alone', () => {
    const html = '<script type="speculationrules" src="/rules.json"></script>'
    expect(loadExternalScriptsDynamically(html)).toBe(html)
  })

  it('is idempotent', () => {
    expect(loadExternalScriptsDynamically(rewritten)).toBe(rewritten)
  })
})

describe('externalScriptLoader', () => {
  const loader = externalScriptLoader([['type', 'module'], ['src', '/_nuxt/entry.js'], ['crossorigin', '']])

  it('waits for the document to be parsed, then recreates the element', () => {
    const { appended, listeners } = runLoader(loader, 'loading')
    expect(appended).toEqual([])

    listeners.DOMContentLoaded!()
    expect(appended).toHaveLength(1)
    expect(appended[0]!.attrs).toEqual({ type: 'module', src: '/_nuxt/entry.js', crossorigin: '' })
    // A script added from JavaScript is async unless told otherwise.
    expect(appended[0]!.async).toBe(false)
  })

  it('loads at once when the document is already parsed', () => {
    expect(runLoader(loader, 'interactive').appended).toHaveLength(1)
  })

  it('keeps an explicit async and drops defer, which does nothing here', () => {
    const { appended } = runLoader(externalScriptLoader([['src', '/a.js'], ['async', ''], ['defer', '']]), 'interactive')
    expect(appended[0]!.attrs).toEqual({ src: '/a.js', async: '' })
    expect(appended[0]!.async).toBeUndefined()
  })

  it('cannot be closed early by an attribute value', () => {
    const html = loadExternalScriptsDynamically('<script src="/a.js?x=&lt;/script&gt;&lt;script&gt;alert(1)"></script>')
    expect(scripts(html)).toHaveLength(1)
    expect(html.match(/<\/script>/g)).toHaveLength(1)
    const { appended } = runLoader(scripts(html)[0]!.body, 'interactive')
    expect(appended[0]!.attrs.src).toBe('/a.js?x=</script><script>alert(1)')
  })
})

describe('collectInlineScriptHashes', () => {
  it('hashes every inline body, data blocks included, and skips external and empty ones', () => {
    expect(collectInlineScriptHashes(PAGE)).toEqual([
      sha256('window.dataLayer=[]'),
      sha256('{"@type":"WebSite"}'),
      sha256('window.__NUXT__={}'),
      sha256('[1]'),
    ])
    expect(collectInlineScriptHashes('<script> </script><script src="/a.js"></script>')).toEqual([])
  })
})

describe('inline event handlers', () => {
  it('allows the @nuxt/image error marker by hash', () => {
    const hashes = collectInlineHandlerHashes(PAGE)
    expect(hashes).toEqual([sha256('this.setAttribute(\'data-error\', 1)')])
    expect(buildCsp([], hashes)).toContain(`'unsafe-hashes' ${hashes[0]} 'strict-dynamic'`)
  })

  it('never allows a handler that is not on the list', () => {
    expect(collectInlineHandlerHashes('<img onerror="alert(1)"><a onclick="steal()">x</a>')).toEqual([])
  })

  it('adds unsafe-hashes only to a page that needs it', () => {
    expect(buildCsp(['\'sha256-x\''])).not.toContain('unsafe-hashes')
  })

  // The hash is of the exact source text, so a reworded handler in a new
  // @nuxt/image release would bring the violations back without a word.
  it('still matches what @nuxt/image renders', () => {
    for (const component of ['NuxtImg.vue', 'NuxtPicture.vue']) {
      const path = fileURLToPath(new URL(`../../node_modules/@nuxt/image/dist/runtime/components/${component}`, import.meta.url))
      const handlers = [...readFileSync(path, 'utf8').matchAll(/onerror:\s*"([^"]+)"/g)].map(m => m[1])
      expect(handlers.length, `${component} no longer renders an inline onerror`).toBeGreaterThan(0)
      for (const handler of handlers)
        expect(ALLOWED_INLINE_HANDLERS).toContain(handler)
    }
  })
})

describe('buildCsp', () => {
  const csp = buildCsp(['\'sha256-abc\''])

  it('stays strict: hashes plus strict-dynamic, no plugins, no base hijack', () => {
    expect(csp).toContain('script-src \'sha256-abc\' \'strict-dynamic\'')
    expect(csp).toContain('object-src \'none\'')
    expect(csp).toContain('base-uri \'self\'')
    expect(csp).not.toMatch(/\s'unsafe-eval'/)
  })

  it('is escaped for the meta attribute', () => {
    expect(cspMetaTag('a "b" & c')).toBe('<meta http-equiv="Content-Security-Policy" content="a &quot;b&quot; &amp; c">')
  })
})
