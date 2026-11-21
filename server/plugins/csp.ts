import {
  buildCsp,
  collectInlineHandlerHashes,
  collectInlineScriptHashes,
  cspMetaTag,
  loadExternalScriptsDynamically,
} from '../utils/csp'

/**
 * Puts the Content-Security-Policy into every rendered page as a <meta>.
 *
 * A <meta> and not a header because prerendered pages are static files: the
 * Node preset doesn't persist route headers, so the policy has to travel inside
 * the document. `render:html` runs for prerendering too (the prerenderer
 * renders through this same Nitro app), so one hook covers both.
 */
export default defineNitroPlugin((nitroApp) => {
  // CSP in dev blocks Vite's HMR scripts and eval-based reloading. The
  // routeRules HTTP headers (X-Content-Type-Options etc.) are still active.
  if (import.meta.dev)
    return

  nitroApp.hooks.hook('render:html', (html) => {
    const sections = [html.head, html.bodyPrepend, html.body, html.bodyAppend]
    // Before hashing: the loaders this writes are inline scripts themselves.
    for (const section of sections) {
      for (let i = 0; i < section.length; i++)
        section[i] = loadExternalScriptsDynamically(section[i]!)
    }

    const markup = sections.flat().join('')
    const csp = buildCsp(collectInlineScriptHashes(markup), collectInlineHandlerHashes(markup))
    // First in <head>, so it is in force before any <script> is parsed.
    html.head.unshift(cspMetaTag(csp))
  })
})
