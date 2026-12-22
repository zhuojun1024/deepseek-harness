/**
 * Configuration of the WeChat ClawBot (iLink) adapter.
 *
 * iLink is an HTTP long-polling protocol: `botToken` (from the QR pairing) authenticates every business request, the
 * cursor (`get_updates_buf`) is owned by the poll loop, and secrets (token, context tokens, typing tickets, CDN
 * encrypted params, AES keys) never reach the logs.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/config
 */

import z from '@deepseek-ai/schemastery'

/** Fixed iLink entry host of the QR pairing flow (2.4.6). */
export const DEFAULT_QR_HOST = 'https://ilinkai.weixin.qq.com'

/** Official default CDN base of the 2.4.6 client; used only when the server gives no full upload URL. */
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

/** Adapter configuration. */
export interface ClawbotConfig {
  /** iLink API host (business endpoints are resolved against it). */
  baseUrl: string
  /** Bearer token of the paired bot; obtained by the QR pairing and stored by the connector credential store. */
  botToken: string
  /** `ilink_bot_id` of the paired account; the bot's own platform identity. */
  ilinkBotId: string
  /** Channel version reported in `base_info`. */
  channelVersion: string
  /** `iLink-App-ClientVersion` integer: `(major << 16) | (minor << 8) | patch`. */
  clientVersion: number
  /** Attribution token of `base_info.bot_agent`. */
  botAgent: string
  /** Client timeout of one `getupdates` long poll; the server suggestion (`longpolling_timeout_ms`) wins when positive. */
  pollTimeoutMs: number
  /** Timeout of one business request (`sendmessage`, `getuploadurl`, `getconfig`, …). */
  requestTimeoutMs: number
  /** Base delay of the poll backoff after a failed poll; doubles per failure up to {@link ClawbotConfig.backoffMaxMs}. */
  backoffBaseMs: number
  /** Ceiling of the poll backoff. */
  backoffMaxMs: number
  /** CDN base used only when `getuploadurl` gives no full upload URL. */
  cdnBaseUrl: string
  /** Largest inbound media blob the adapter downloads and decrypts (official inbound cap is 100 MiB). */
  maxInboundMediaBytes: number
}

export const Config: z<ClawbotConfig> = z.object({
  baseUrl: z.string().role('url').default(DEFAULT_QR_HOST).description('iLink 业务 API 主机。'),
  botToken: z.string().role('secret').required().description('配对所得 Bearer token；由凭据库保管，不写入日志。'),
  ilinkBotId: z.string().required().description('配对账号的 ilink_bot_id。'),
  channelVersion: z.string().default('2.4.6').description('base_info.channel_version。'),
  clientVersion: z.natural().min(0).default(132_102).description('iLink-App-ClientVersion 整数版本号 (major<<16|minor<<8|patch)。'),
  botAgent: z.string().default('dsh-im-connector-clawbot/0.1.0').description('base_info.bot_agent 归因 token。'),
  pollTimeoutMs: z.natural().min(1_000).role('ms').default(35_000).description('getupdates 长轮询客户端超时；服务端建议值优先。'),
  requestTimeoutMs: z.natural().min(1_000).role('ms').default(15_000).description('业务请求超时。'),
  backoffBaseMs: z.natural().min(100).role('ms').default(500).description('轮询失败退避基数。'),
  backoffMaxMs: z.natural().min(1_000).role('ms').default(30_000).description('轮询退避上限。'),
  cdnBaseUrl: z.string().role('url').default(DEFAULT_CDN_BASE_URL).description('CDN 基地址（仅回退拼接用）。'),
  maxInboundMediaBytes: z.natural().min(1).default(100 * 1024 * 1024).description('入站媒体下载解密上限（字节）。'),
}).description('微信 ClawBot（iLink）适配器设置')

/**
 * Strip the trailing slash so route paths can be appended with one `/`.
 *
 * @param baseUrl - configured host.
 * @returns the host without a trailing slash.
 */
export function trimHost(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}
