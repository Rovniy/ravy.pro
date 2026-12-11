import { describe, expect, it, vi } from 'vitest'
import { GATED_TOOL_KEYS, GATED_TOOLS, isValidToolKey } from '../../data/services'
import { canUseMcp, decideToolAccess, mcpAllowedEmails } from '../../server/utils/access'

describe('access — decideToolAccess', () => {
  it('admin can access any tool, even unknown keys', () => {
    expect(decideToolAccess(true, [], 'shortify')).toBe(true)
    expect(decideToolAccess(true, [], 'anything')).toBe(true)
  })

  it('grantee can access only granted tools', () => {
    expect(decideToolAccess(false, ['shortify'], 'shortify')).toBe(true)
    expect(decideToolAccess(false, ['shortify'], 'contract-scanner')).toBe(false)
  })

  it('no grants → no access', () => {
    expect(decideToolAccess(false, [], 'shortify')).toBe(false)
  })
})

describe('access — MCP allowlist', () => {
  const event = {} as never
  const config = (c: Record<string, string>) => vi.stubGlobal('useRuntimeConfig', () => c)

  it('admits only the listed accounts, case-insensitively', () => {
    config({ mcpAllowedEmails: 'owner@example.com', shortifyAdminEmail: 'admin@example.com' })
    expect(canUseMcp(event, 'Owner@Example.com')).toBe(true)
    // The list replaces the admin fallback, it does not add to it.
    expect(canUseMcp(event, 'admin@example.com')).toBe(false)
    expect(canUseMcp(event, 'coauthor@example.com')).toBe(false)
  })

  it('falls back to the admin email, and to nobody', () => {
    config({ mcpAllowedEmails: '', shortifyAdminEmail: 'Admin@Example.com' })
    expect(mcpAllowedEmails(event)).toEqual(['admin@example.com'])
    config({ mcpAllowedEmails: '', shortifyAdminEmail: '' })
    expect(mcpAllowedEmails(event)).toEqual([])
    expect(canUseMcp(event, '')).toBe(false)
  })
})

describe('access — tool registry', () => {
  it('has unique keys and exposes them', () => {
    const keys = GATED_TOOLS.map(t => t.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(GATED_TOOL_KEYS).toEqual(keys)
  })

  it('validates known and rejects unknown keys', () => {
    expect(isValidToolKey('shortify')).toBe(true)
    // contract-scanner is no longer gated (it's a public, paid tool now).
    expect(isValidToolKey('contract-scanner')).toBe(false)
    expect(isValidToolKey('nope')).toBe(false)
  })
})
