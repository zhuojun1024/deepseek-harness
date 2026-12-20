/**
 * Inbound decoding: one `getupdates` message into one `message` session. Group-carrying messages are refused (the
 * official plugin fixes `ChatType` to direct and has no group send branch), unknown item types are skipped rather
 * than read as text, and media is downloaded + decrypted into a local file the resource fetcher can read. Text stays
 * top-level inline children — no `<p>` wrapping — so the IM host's slash-command parser reads `/name` on installed
 * host versions that only inspect the top level. The context token of every inbound is remembered per chat for the
 * proactive-send fallback in the text mode.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/decode
 */

import { pathToFileURL } from 'node:url'
import { h, type Element } from '@deepseek-ai/satori-element'
import type { Session } from '@deepseek-ai/cordis-plugin-im-core'
import type { ClawbotBot } from './bot.ts'
import type { IlinkItem, IlinkMessage } from './client.ts'
import { decodeAesKey } from './crypto.ts'
import type { ClawbotReferrer } from './types.ts'
import { downloadInboundMedia, mediaDir } from './media.ts'

/** Wire media envelope fields the decoder reads. */
interface CdnMedia {
  full_url?: string
  encrypt_query_param?: string
  aes_key?: string
}

/**
 * One inbound message as a session, or `undefined` when there is nothing to publish.
 *
 * @param bot - the adapter.
 * @param msg - the wire envelope.
 * @param signal - run abort; media downloads honour it.
 * @returns the `message` session.
 */
export async function messageSession(bot: ClawbotBot, msg: IlinkMessage, signal: AbortSignal): Promise<Session | undefined> {
  const from = msg.from_user_id
  if (!from) return undefined
  if (msg.group_id) {
    bot.ctx.logger.warn(`[${bot.id}] refusing a message carrying group_id (ClawBot is personal-only)`)
    return undefined
  }
  const children = await itemsToChildren(bot, msg.item_list ?? [], from, signal)
  if (!children.length) return undefined
  if (msg.context_token) bot.rememberContext(from, msg.context_token)
  const referrer: ClawbotReferrer = { contextToken: msg.context_token ?? '', chat: from }
  const id = String(msg.message_id ?? msg.client_id ?? msg.seq ?? Date.now())
  return bot.session({
    type: 'message',
    id: `${from}:${id}`,
    timestamp: msg.create_time_ms ?? Date.now(),
    message: {
      id,
      chat: { id: from, type: 'direct' },
      sender: { id: from },
      content: h('message', ...children),
      mentions: { self: false, all: false, users: [] },
      time: msg.create_time_ms ?? Date.now(),
      referrer,
    },
    referrer,
  })
}

/** Element children of one item list; media items download + decrypt first. */
async function itemsToChildren(bot: ClawbotBot, items: IlinkItem[], from: string, signal: AbortSignal): Promise<Element[]> {
  const out: Element[] = []
  for (const item of items) {
    switch (item.type) {
      case 1: {
        const text = item.text_item?.text
        if (text) out.push(h('text', { content: text }))
        break
      }
      case 2: {
        const image = item.image_item as { media?: CdnMedia; aeskey?: string } | undefined
        const src = await mediaSrc(bot, image?.media, imageKeyHex(image?.aeskey), `img-${from}`, signal, 'jpg')
        if (src) out.push(h('img', { src, alt: '图片' }))
        break
      }
      case 3: {
        const voice = item.voice_item as { text?: string; media?: CdnMedia } | undefined
        if (voice?.text) out.push(h('text', { content: voice.text }))
        else {
          const src = await mediaSrc(bot, voice?.media, undefined, `voice-${from}`, signal, 'silk')
          if (src) out.push(h('audio', { src, name: `${from}.silk` }))
        }
        break
      }
      case 4: {
        const file = item.file_item as { media?: CdnMedia; file_name?: string } | undefined
        const src = await mediaSrc(bot, file?.media, undefined, `file-${from}`, signal, 'bin')
        if (src) out.push(h('file', { src, name: file?.file_name ?? `${from}.bin` }))
        break
      }
      case 5: {
        const video = item.video_item as { media?: CdnMedia } | undefined
        const src = await mediaSrc(bot, video?.media, undefined, `video-${from}`, signal, 'mp4')
        if (src) out.push(h('video', { src }))
        break
      }
      default: break
    }
  }
  return out
}

/** Raw key bytes of the image hex `aeskey` field, when present. */
function imageKeyHex(hex: string | undefined): Uint8Array | undefined {
  if (!hex) return undefined
  return Buffer.from(hex, 'hex')
}

/** Download + decrypt one inbound media into the per-bot temp dir, as a `file:` URL; `undefined` on refusal. */
async function mediaSrc(bot: ClawbotBot, media: CdnMedia | undefined, keyHex: Uint8Array | undefined, label: string, signal: AbortSignal, ext: string): Promise<string | undefined> {
  if (!media) return undefined
  let key = keyHex
  try {
    if (!key && media.aes_key) key = decodeAesKey(media.aes_key)
    if (!key) throw new Error('clawbot: inbound media carries no AES key')
    const dest = `${mediaDir(bot.config.ilinkBotId)}/${label}-${Date.now()}.${ext}`
    await downloadInboundMedia(bot.client, media as Record<string, unknown>, key, dest, bot.config.maxInboundMediaBytes, signal)
    return pathToFileURL(dest).href
  } catch (error) {
    bot.ctx.logger.warn(`[${bot.id}] inbound media refused: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}
