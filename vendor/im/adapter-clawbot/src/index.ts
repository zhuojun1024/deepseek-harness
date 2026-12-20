/**
 * WeChat ClawBot (iLink) adapter: the `text` mode, the iLink client, the AES media pipeline and the error taxonomy.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot
 */

import { ClawbotBot } from './bot.ts'

export * from './config.ts'
export * from './errors.ts'
export * from './client.ts'
export * from './crypto.ts'
export * from './bot.ts'
export * from './decode.ts'
export * from './media.ts'
export * from './modes/text.ts'
export * from './types.ts'

export default ClawbotBot
