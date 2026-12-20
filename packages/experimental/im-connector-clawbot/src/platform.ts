/**
 * The `clawbot` platform registration handed to `ctx.imConnector`, and the readiness probe of one bot.
 *
 * @module @deepseek-ai/dsh-im-connector-clawbot/platform
 */

import ClawbotBot, { DEFAULT_CDN_BASE_URL, DEFAULT_QR_HOST } from '@deepseek-ai/cordis-plugin-im-adapter-clawbot'
import type { ClawbotConfig } from '@deepseek-ai/cordis-plugin-im-adapter-clawbot'
import type { ImBotReadiness, ImConnectorPlatform } from '@deepseek-ai/dsh-im-connector'
import { ClawbotOptionsSchema, IlinkClient, type ClawbotOptions } from './types.ts'
import { provisionClawbot } from './provision.ts'

/** Id of the platform registration and of its bots' `platform` field. */
export const PLATFORM_ID = 'clawbot'

/**
 * The `clawbot` platform registration.
 *
 * @returns the registration `ctx.imConnector.registerPlatform` takes.
 */
export function clawbotPlatform(): ImConnectorPlatform<ClawbotOptions> {
  return {
    id: PLATFORM_ID,
    options: ClawbotOptionsSchema,
    adapter: ClawbotBot,
    satoriId: ilinkBotId => `clawbot:${ilinkBotId}`,
    adapterConfig(bot, options, secret): Partial<ClawbotConfig> {
      return {
        botToken: secret,
        ilinkBotId: bot.appId,
        ...options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl },
      }
    },
    provision: session => provisionClawbot(session),
    check: async (bot, _options, secret, signal): Promise<ImBotReadiness> => {
      const client = new IlinkClient({
        baseUrl: DEFAULT_QR_HOST,
        botToken: secret,
        ilinkBotId: bot.appId,
        channelVersion: '2.4.6',
        clientVersion: 132_102,
        botAgent: 'dsh-im-connector-clawbot/0.1.0',
        pollTimeoutMs: 35_000,
        requestTimeoutMs: 15_000,
        backoffBaseMs: 500,
        backoffMaxMs: 30_000,
        cdnBaseUrl: DEFAULT_CDN_BASE_URL,
        maxInboundMediaBytes: 100 * 1024 * 1024,
      })
      try {
        await client.notify('start', signal)
        return { kind: 'ready' }
      } catch (error) {
        return { kind: 'unknown', error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}
