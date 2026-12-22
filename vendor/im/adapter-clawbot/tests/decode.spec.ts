/**
 * Decode and serialize regressions of the ClawBot adapter: inbound text stays top-level inline children so the IM
 * host's slash-command parser reads `/name` on installed host versions that only inspect the top level, and
 * `serialize` falls back to the per-chat context-token cache when the send target carries no referrer, and
 * outbound file names decode the percent-encoded `file:` basename back to the written name.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Satori, type ResourceRef, type SerializeContext } from '@deepseek-ai/cordis-plugin-im-core'
import { ClawbotBot } from '../src/bot.ts'
import { Config, type ClawbotConfig } from '../src/config.ts'
import { messageSession } from '../src/decode.ts'
import { decodeMediaName } from '../src/modes/text.ts'
import type { IlinkMessage } from '../src/client.ts'

const CHAT = 'user-self'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** The adapter without the service lifecycle: no poll loop, so no request leaves the process. */
async function newBot(): Promise<ClawbotBot> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Satori)
  const config: ClawbotConfig = Config({ botToken: 'secret', ilinkBotId: 'bot-1' } as ClawbotConfig)
  return new ClawbotBot(ctx, config)
}

function textMessage(text: string, contextToken?: string): IlinkMessage {
  return {
    message_id: 7,
    from_user_id: CHAT,
    create_time_ms: 1_000,
    ...(contextToken === undefined ? {} : { context_token: contextToken }),
    item_list: [{ type: 1, text_item: { text } }],
  }
}

function serializeContext(bot: ClawbotBot, referrer?: { contextToken: string }): SerializeContext {
  return {
    bot,
    target: { chat: { id: CHAT, type: 'direct' }, ...(referrer === undefined ? {} : { referrer }) },
    mode: 'text',
    index: 0,
    count: 1,
    options: {},
  }
}

describe('decode', () => {
  it('keeps inbound text as top-level inline children, not wrapped in <p>', async () => {
    const bot = await newBot()
    const session = await messageSession(bot, textMessage('/list now', 'ctx-1'), new AbortController().signal)
    expect(session).toBeDefined()
    const content = session?.message?.content
    expect(content?.type).toBe('message')
    const head = content?.children[0]
    expect(head?.type).toBe('text')
    expect((head?.attrs as { content?: string }).content).toBe('/list now')
  })

  it('refuses messages carrying group_id', async () => {
    const bot = await newBot()
    const session = await messageSession(bot, { ...textMessage('hi'), group_id: 'g1' }, new AbortController().signal)
    expect(session).toBeUndefined()
  })

  it('remembers the context token per chat', async () => {
    const bot = await newBot()
    await messageSession(bot, textMessage('hi', 'ctx-9'), new AbortController().signal)
    expect(bot.contextTokenFor(CHAT)).toBe('ctx-9')
    expect((await newBot()).contextTokenFor(CHAT)).toBeUndefined()
  })
})

describe('text mode media names', () => {
  it('decodes a percent-encoded file: basename back to the written name', () => {
    expect(decodeMediaName('%E7%A7%9F%E5%9F%BA%E5%90%88%E5%90%8C.pdf')).toBe('租基合同.pdf')
    expect(decodeMediaName('plain.pdf')).toBe('plain.pdf')
    expect(decodeMediaName('%E7%')).toBe('%E7%')
  })

  it('decodes the resolved media name on the wire', async () => {
    const bot = await newBot()
    const ref = { kind: 'file', src: 'file:///D:/a.pdf' } as ResourceRef
    const payload = bot.modes.text.serialize(
      {
        draft: { kind: 'media', tag: 'file', ref },
        resolved: new Map([[ref, { key: 'PARAM', extra: { aesKeyHex: '0'.repeat(32), size: 3, name: '%E7%A7%9F%E5%9F%BA.pdf' } }]]),
      },
      serializeContext(bot, { contextToken: 'ctx-1' }),
    )
    const [item] = payload.msg.item_list
    const fileItem = (item as { file_item?: { file_name?: string } }).file_item
    expect(fileItem?.file_name).toBe('租基.pdf')
  })
})

describe('text mode serialize context token', () => {
  it('falls back to the cached inbound token when the target carries no referrer', async () => {
    const bot = await newBot()
    bot.rememberContext(CHAT, 'ctx-2')
    const payload = bot.modes.text.serialize({ draft: { kind: 'text', text: 'hi' }, resolved: new Map() }, serializeContext(bot))
    expect(payload.msg.context_token).toBe('ctx-2')
  })

  it('prefers the target referrer token over the cache', async () => {
    const bot = await newBot()
    bot.rememberContext(CHAT, 'ctx-2')
    const payload = bot.modes.text.serialize(
      { draft: { kind: 'text', text: 'hi' }, resolved: new Map() },
      serializeContext(bot, { contextToken: 'ctx-ref' }),
    )
    expect(payload.msg.context_token).toBe('ctx-ref')
  })

  it('throws instead of publishing without any context token', async () => {
    const bot = await newBot()
    expect(() => bot.modes.text.serialize({ draft: { kind: 'text', text: 'hi' }, resolved: new Map() }, serializeContext(bot)))
      .toThrow(/no context token/)
  })
})
