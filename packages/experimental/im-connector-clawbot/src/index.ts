/**
 * WeChat ClawBot connector: registers the `clawbot` platform (QR pairing, readiness) and mounts the per-chat session
 * command layer (`/new`, `/list`, `/rm`, `/switch`) at the head of the `im/message` waterfall.
 *
 * @module @deepseek-ai/dsh-im-connector-clawbot
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ImMessageEvent, ImOutcome } from '@deepseek-ai/dsh-im'
import { ClawbotCommands } from './commands.ts'
import { type ClawbotConnectorConfig } from './config.ts'
import { clawbotPlatform } from './platform.ts'

export { Config, type ClawbotConnectorConfig } from './config.ts'
export { BY, BUILTIN_ORDER, ClawbotCommands, clawbotChatsDomain, type ClawbotChatRegistry, type ClawbotChatsDomain } from './commands.ts'
export { PLATFORM_ID, clawbotPlatform } from './platform.ts'
export { provisionClawbot } from './provision.ts'
export { ClawbotOptionsSchema, type ClawbotOptions } from './types.ts'

export const name = 'im-connector-clawbot'
/** The IM connector registry and the durable override storage. */
export const inject = ['imConnector', 'storageDomain']

/**
 * Register the platform and mount the command layer.
 *
 * @param ctx - context carrying `imConnector` and `storageDomain`.
 * @param config - resolved operator configuration.
 * @returns resolution once the platform is registered and the registry is open.
 */
export async function apply(ctx: Context, config: ClawbotConnectorConfig): Promise<void> {
  const disposePlatform = ctx.imConnector.registerPlatform(clawbotPlatform())
  ctx.effect(() => () => disposePlatform())
  const commands = new ClawbotCommands(ctx, config)
  ctx.effect(() => () => commands.dispose())
  ctx.on('im/message', (event: ImMessageEvent, next: () => Promise<ImOutcome>) => commands.handle(event, next), { prepend: true })
  await commands.start()
}
