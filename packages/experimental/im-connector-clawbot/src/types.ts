/**
 * Shared option schema and client re-export of the connector.
 *
 * @module @deepseek-ai/dsh-im-connector-clawbot/types
 */

import z from '@deepseek-ai/schemastery'

export { IlinkClient } from '@deepseek-ai/cordis-plugin-im-adapter-clawbot'

/** Platform options of one ClawBot bot. */
export interface ClawbotOptions {
  /** iLink host override; defaults to the official entry. */
  baseUrl?: string
}

/** The bot options schema of the platform registration. */
export const ClawbotOptionsSchema: z<Record<string, unknown>, ClawbotOptions> = z.object({
  baseUrl: z.string().role('url').description('iLink 主机覆盖；默认官方入口。'),
})
