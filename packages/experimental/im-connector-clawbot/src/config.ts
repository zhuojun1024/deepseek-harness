/**
 * Configuration of the ClawBot connector plugin.
 *
 * @module @deepseek-ai/dsh-im-connector-clawbot/config
 */

import z from '@deepseek-ai/schemastery'

/** Connector plugin configuration. */
export interface ClawbotConnectorConfig {
  /** Reply language of the session command layer. */
  locale: 'zh' | 'en'
}

export const Config: z<ClawbotConnectorConfig> = z.object({
  locale: z.union(['zh', 'en'] as const).default('zh').description('命令层回复语言。'),
}).description('微信 ClawBot 连接器设置')
