/**
 * WeChat ClawBot connector: registers the `clawbot` platform (QR pairing, readiness) with the IM connector. Every
 * chat is served by the IM host's default dispatcher session; there is no per-chat session command layer.
 *
 * @module @deepseek-ai/dsh-im-connector-clawbot
 */

import type { Context } from '@deepseek-ai/cordis'
import { clawbotPlatform } from './platform.ts'

export { PLATFORM_ID, clawbotPlatform } from './platform.ts'
export { provisionClawbot } from './provision.ts'
export { ClawbotOptionsSchema, type ClawbotOptions } from './types.ts'

export const name = 'im-connector-clawbot'
/** The IM connector registry. */
export const inject = ['imConnector']

/**
 * Register the platform.
 *
 * @param ctx - context carrying `imConnector`.
 * @returns resolution once the platform is registered.
 */
export async function apply(ctx: Context): Promise<void> {
  const disposePlatform = ctx.imConnector.registerPlatform(clawbotPlatform())
  ctx.effect(() => () => disposePlatform())
}
