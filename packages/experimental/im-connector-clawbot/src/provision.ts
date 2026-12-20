/**
 * QR pairing of a ClawBot application: request the ticket, hand its page to the human, long-poll the status and
 * return the credentials on `confirmed`. QR refreshes are bounded (3); the host switch after `scaned_but_redirect`
 * is applied to the client before polling continues. Secrets never reach a notice.
 *
 * @module @deepseek-ai/dsh-im-connector-clawbot/provision
 */

import { IlinkClient, type ClawbotOptions } from './types.ts'
import { DEFAULT_CDN_BASE_URL, DEFAULT_QR_HOST } from '@deepseek-ai/cordis-plugin-im-adapter-clawbot'
import type { ImProvisioned, ImProvisionSession } from '@deepseek-ai/dsh-im-connector'

/** QR refresh budget of one provisioning run. */
const MAX_REFRESHES = 3

/**
 * Pair one ClawBot bot by QR scan.
 *
 * @param session - the provisioning surface: options, label, abort and the human interaction.
 * @returns the new application's credentials.
 * @throws when pairing expires or the platform refuses.
 */
export async function provisionClawbot(session: ImProvisionSession<ClawbotOptions>): Promise<ImProvisioned> {
  const client = new IlinkClient({
    baseUrl: DEFAULT_QR_HOST,
    botToken: '',
    ilinkBotId: '',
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
  let ticket = await client.getQrcode([], session.signal)
  const show = (): void => {
    session.notify({ message: 'Scan the QR code with WeChat to bind the ClawBot.', url: ticket.qrcodeImgContent ?? '' })
  }
  show()
  let verifyCode: string | undefined
  for (let refresh = 0; refresh <= MAX_REFRESHES; refresh++) {
    const status = await client.getQrcodeStatus(ticket.qrcode, verifyCode, session.signal)
    if (status.status === 'confirmed') {
      if (!status.botToken || !status.ilinkBotId) throw new Error('clawbot: confirmed pairing lacks credentials')
      return { appId: status.ilinkBotId, secret: status.botToken, owner: status.ilinkUserId, options: {} }
    }
    if (status.status === 'expired') {
      if (refresh === MAX_REFRESHES) throw new Error('clawbot: pairing expired after refreshes')
      ticket = await client.getQrcode([], session.signal)
      show()
      continue
    }
    if (status.status === 'need_verifycode') {
      if (!status.verifyCode) throw new Error('clawbot: verification required but no code provided')
      verifyCode = status.verifyCode
      continue
    }
    if (status.status === 'scaned_but_redirect' && status.redirectHost) {
      client.config.baseUrl = `https://${status.redirectHost}`
      continue
    }
    if (status.status === 'verify_code_blocked') throw new Error('clawbot: verification code blocked')
    // `wait` / `scaned` / `binded_redirect`: the server long-polls; loop to the next status.
  }
  throw new Error('clawbot: pairing expired after refreshes')
}
