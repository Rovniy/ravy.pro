// Single source of truth for analytics event names + tool identifiers.
//
// Events are pushed to `window.dataLayer` (see composables/useAnalytics.ts) and
// forwarded to GA4 by GTM (`GTM-57T2XCRL`, see data/gtm.ts). Firing is gated by
// GCM v2 Consent Mode — GTM only forwards to GA4 once `analytics_storage` is
// granted, so app code never needs to check consent itself.
//
// Naming follows GA4 conventions (snake_case). `begin_checkout`, `purchase`,
// `login` and `logout` are GA4 standard events so the built-in funnel and
// monetization reports work out of the box; everything else is custom.

export const EVENTS = {
  // Tools
  TOOL_VIEW: 'tool_view',
  TOOL_ACTION: 'tool_action',
  TOOL_DOWNLOAD: 'tool_download',
  TOOL_ERROR: 'tool_error',
  TOOL_RATE: 'tool_rate',

  // Blog
  BLOG_VIEW: 'blog_view',
  BLOG_READ_PROGRESS: 'blog_read_progress',
  BLOG_COMPLETE: 'blog_complete',
  BLOG_FILTER: 'blog_filter',
  BLOG_SEARCH: 'blog_search',

  // Navigation & links
  OUTBOUND_CLICK: 'outbound_click',
  NAV_CLICK: 'nav_click',
  CTA_CLICK: 'cta_click',

  // Conversions
  NEWSLETTER_SUBSCRIBE: 'newsletter_subscribe',
  CONTACT_CLICK: 'contact_click',
  LOGIN: 'login',
  LOGOUT: 'logout',

  // Services funnel (/services, /services/*). `service_view` mirrors
  // `tool_view` so the view→inquiry rate survives a slug change;
  // `service_inquiry` is the conversion and carries { service, location }.
  SERVICE_VIEW: 'service_view',
  SERVICE_INQUIRY: 'service_inquiry',

  // Creative work (/games, /music, /animation). `project_view` mirrors
  // `tool_view` and carries { project, kind }; `store_click` is the conversion
  // ({ project, store }); the two play events fire when a click-to-load player
  // is started ({ project, item }).
  PROJECT_VIEW: 'project_view',
  STORE_CLICK: 'store_click',
  MUSIC_PLAY: 'music_play',
  VIDEO_PLAY: 'video_play',
  // Press kit at /games/<slug>/press: the ZIP download ({ project, files }) and
  // a copied description ({ project, item: 'short' | 'long' }).
  PRESS_KIT_DOWNLOAD: 'press_kit_download',
  PRESS_COPY: 'press_copy',

  // TIL notes at /til. `til_view` carries { slug, topics }; `til_share` fires
  // when a reader shares or copies a note's link ({ slug, network }).
  TIL_VIEW: 'til_view',
  TIL_SHARE: 'til_share',
  // ⌘K command palette. `command_palette_open` carries { source } (shortcut,
  // header, hero, mobile); `command_palette_action` is a picked result with
  // { item_type, item_id, action, position, query_length, scope }. A picked
  // result after typing also sends the GA4 standard `search` ({ search_term }).
  PALETTE_OPEN: 'command_palette_open',
  PALETTE_ACTION: 'command_palette_action',
  SEARCH: 'search',

  // Paid funnels (Steam AI disclosure, Contract scanner)
  SCAN_START: 'scan_start',
  SCAN_SUBMIT: 'scan_submit',
  SCAN_RESULT: 'scan_result',
  PAYWALL_VIEW: 'paywall_view',
  BEGIN_CHECKOUT: 'begin_checkout',
  PURCHASE: 'purchase',
} as const

export type AnalyticsEvent = (typeof EVENTS)[keyof typeof EVENTS]

// Stable tool identifiers used as the `tool_id` param across every tool event.
// Keep these short and decoupled from the URL slug so funnels stay stable even
// if a route changes. Runtime array so server routes can validate incoming ids.
export const TOOL_IDS = [
  'qr-code',
  'credit-card',
  'jwt-decoder',
  'image-converter',
  'steam-ai-disclosure',
  'contract-scanner',
  'xploit-translator',
  'xploit-game-ui',
  'tabs-broadcast',
  'ai-humanizer',
] as const

export type ToolId = (typeof TOOL_IDS)[number]

// Maps a tool page path (e.g. '/tools/qr-code-generator') to its ToolId.
// Used by the auto `tool_view` hook in useToolPageSchema(). Returns null for
// non-tool / unknown paths so callers can skip emitting.
export function toolIdFromPath(path: string): ToolId | null {
  const p = path?.split('?')?.at(0)?.replace(/\/+$/, '')
  if (!p)
    return null
  if (p.includes('/tools/qr-code-generator'))
    return 'qr-code'
  if (p.includes('/tools/credit-card-generator'))
    return 'credit-card'
  if (p.includes('/tools/jwt-decoder'))
    return 'jwt-decoder'
  if (p.includes('/tools/image-converter'))
    return 'image-converter'
  if (p.includes('/tools/steam-ai-disclosure'))
    return 'steam-ai-disclosure'
  if (p.includes('/tools/contract-red-flag-scanner'))
    return 'contract-scanner'
  if (p.includes('/tools/xploit-translator'))
    return 'xploit-translator'
  if (p.includes('/tools/xploit-game-ui'))
    return 'xploit-game-ui'
  if (p.includes('/tools/tabs-broadcast'))
    return 'tabs-broadcast'
  if (p.includes('/tools/ai-humanizer'))
    return 'ai-humanizer'
  return null
}
