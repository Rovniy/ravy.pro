import { canUseMcp, requireToolAccess } from '~~/server/utils/access'
import { listConnectedClients } from '~~/server/utils/mcp/oauth-store'

/** MCP clients currently holding a token for the signed-in user, and whether the account may connect any. */
export default defineEventHandler(async (event) => {
  const user = await requireToolAccess(event, 'studio')
  setHeader(event, 'Cache-Control', 'no-store')
  return { mcpAllowed: canUseMcp(event, user.email), clients: await listConnectedClients(user.email) }
})
