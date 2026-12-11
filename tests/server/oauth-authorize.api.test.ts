import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The consent page's two server calls. Who may press Allow (the MCP list on
// top of the studio grant), where a code may go (Claude or loopback, even for
// a client registered before that rule), and the Telegram notice every
// approval sends the owner.

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'

const mocks = vi.hoisted(() => ({
  user: { uid: 'u1', email: 'owner@example.com' },
  client: null as null | { clientId: string, clientName: string, redirectUris: string[], authMethod: string, secretHash: string },
  body: {} as Record<string, unknown>,
  query: {} as Record<string, unknown>,
  config: {} as Record<string, unknown>,
  codes: [] as Array<Record<string, unknown>>,
  telegram: [] as Array<Record<string, any>>,
}))

vi.mock('~~/server/utils/access', async importOriginal => ({
  ...(await importOriginal<typeof import('~~/server/utils/access')>()),
  requireToolAccess: vi.fn(async () => mocks.user),
}))
vi.mock('~~/server/utils/mcp/oauth-store', () => ({
  siteOrigin: () => 'https://ravy.pro',
  getClient: vi.fn(async (id: string) => (mocks.client?.clientId === id ? mocks.client : null)),
  createAuthCode: vi.fn(async (grant: Record<string, unknown>) => {
    mocks.codes.push(grant)
    return 'the-code'
  }),
}))
vi.mock('~~/server/utils/report-error', () => ({ reportServerEvent: vi.fn() }))

const event = {} as never

function request(overrides: Record<string, unknown> = {}) {
  return {
    client_id: 'mcp_claude',
    redirect_uri: CLAUDE,
    response_type: 'code',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'xyz',
    ...overrides,
  }
}

async function allow(body = request()) {
  mocks.body = body
  const { default: handler } = await import('~~/server/api/oauth/authorize.post')
  return handler(event) as Promise<{ redirect: string }>
}

async function check(query = request()) {
  mocks.query = query
  const { default: handler } = await import('~~/server/api/oauth/client.get')
  return handler(event) as Promise<{ ok: boolean, error?: string, redirectHost?: string }>
}

beforeEach(() => {
  mocks.user = { uid: 'u1', email: 'owner@example.com' }
  mocks.client = { clientId: 'mcp_claude', clientName: 'Claude', redirectUris: [CLAUDE], authMethod: 'none', secretHash: '' }
  mocks.config = { mcpAllowedEmails: 'owner@example.com', shortifyAdminEmail: 'owner@example.com', telegramBotToken: 'bot-token', telegramChatId: '42' }
  mocks.codes = []
  mocks.telegram = []
  process.env.TELEGRAM_TEST_SEND = '1'
  vi.stubGlobal('useRuntimeConfig', () => mocks.config)
  vi.stubGlobal('readBody', async () => mocks.body)
  vi.stubGlobal('getQuery', () => mocks.query)
  vi.stubGlobal('setHeader', () => {})
  vi.stubGlobal('createError', (opts: { statusCode: number, statusMessage: string }) => Object.assign(new Error(opts.statusMessage), opts))
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    mocks.telegram.push(JSON.parse(String(init.body)))
    return Response.json({ ok: true, result: { message_id: 1 } })
  }))
})
afterEach(() => {
  delete process.env.TELEGRAM_TEST_SEND
})

describe('approving (POST /api/oauth/authorize)', () => {
  it('issues a code to an allowed account and tells the owner in Telegram', async () => {
    const res = await allow()
    expect(res.redirect).toBe(`${CLAUDE}?code=the-code&state=xyz&iss=https%3A%2F%2Fravy.pro`)
    expect(mocks.codes).toHaveLength(1)
    expect(mocks.telegram).toHaveLength(1)
    expect(mocks.telegram[0]).toMatchObject({ chat_id: '42', parse_mode: 'HTML' })
    const text = String(mocks.telegram[0]!.text)
    expect(text).toContain('Claude')
    expect(text).toContain('claude.ai')
    expect(text).toContain('owner@example.com')
    expect(text).toContain('https://ravy.pro/account?tab=mcp')
  })

  it('escapes a hostile client name in the notice', async () => {
    mocks.client = { ...mocks.client!, clientName: '<b>Claude</b><a href="x">' }
    await allow()
    expect(String(mocks.telegram[0]!.text)).toContain('&lt;b&gt;Claude&lt;/b&gt;&lt;a href="x"&gt;')
  })

  it('refuses a studio user who is not on the MCP list', async () => {
    mocks.user = { uid: 'u2', email: 'coauthor@example.com' }
    await expect(allow()).rejects.toMatchObject({ statusCode: 403 })
    expect(mocks.codes).toHaveLength(0)
    expect(mocks.telegram).toHaveLength(0)
  })

  it('falls back to the admin email when the list is empty, and to nobody without one', async () => {
    mocks.config = { ...mocks.config, mcpAllowedEmails: '' }
    await expect(allow()).resolves.toHaveProperty('redirect')
    mocks.config = { ...mocks.config, mcpAllowedEmails: '', shortifyAdminEmail: '' }
    await expect(allow()).rejects.toMatchObject({ statusCode: 403 })
  })

  // Registered before the allowlist, with a callback on someone else's site.
  it('never sends a code to a callback outside the allowlist', async () => {
    mocks.client = { ...mocks.client!, clientName: 'Claude', redirectUris: ['https://attacker.example/cb'] }
    await expect(allow(request({ redirect_uri: 'https://attacker.example/cb' }))).rejects.toMatchObject({ statusCode: 400 })
    expect(mocks.codes).toHaveLength(0)
  })

  it('accepts a loopback callback on any port (Claude Code)', async () => {
    mocks.client = { ...mocks.client!, clientName: 'Claude Code', redirectUris: ['http://localhost:47809/callback'] }
    const res = await allow(request({ redirect_uri: 'http://localhost:51234/callback' }))
    expect(res.redirect).toMatch(/^http:\/\/localhost:51234\/callback\?code=the-code/)
  })
})

describe('checking the request (GET /api/oauth/client)', () => {
  it('passes a Claude request and names where it returns to', async () => {
    expect(await check()).toMatchObject({ ok: true, redirectHost: 'claude.ai' })
  })

  it('stops a legacy client with a foreign callback before the page shows Allow', async () => {
    mocks.client = { ...mocks.client!, redirectUris: ['https://attacker.example/cb'] }
    const res = await check(request({ redirect_uri: 'https://attacker.example/cb' }))
    expect(res.ok).toBe(false)
    expect(res).not.toHaveProperty('redirectable')
  })
})
