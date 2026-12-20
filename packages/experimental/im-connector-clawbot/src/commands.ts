/**
 * The per-chat session command layer of ClawBot chats: `/new`, `/list`, `/rm N`, `/switch N` at the head of the
 * `im/message` waterfall, plus the active-session override that routes later messages of a switched chat into the
 * chosen hosted session instead of the default one.
 *
 * The override registry (`im_clawbot_chats`) stores one active session key per chat; numbering is the stable order
 * of `sessions.forChat(chat)`. Resets go through the native `sessions.reset` receipt, so a redelivery or a restart
 * replays the outcome instead of resetting twice.
 *
 * @module @deepseek-ai/dsh-im-connector-clawbot/commands
 */

import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type { ImChatKey, ImMessageEvent, ImOutcome, ImSessionRecord } from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-session-title'
import type { ClawbotConnectorConfig } from './config.ts'
import { stringsOf, type ClawbotStrings } from './locale.ts'

/** Command names this layer answers. */
export const BUILTIN_ORDER: readonly string[] = ['new', 'list', 'rm', 'switch']
/** Outcome attribution the core stores with a handled message. */
export const BY = 'clawbot-commands'

const BUILTINS: ReadonlySet<string> = new Set(BUILTIN_ORDER)

/** Override registry row of one chat: the active hosted session key, absent while the default routes. */
export interface ClawbotChatRegistry {
  active?: string
}

const registrySchema = z.object({ active: z.exactOptional(z.string()) })

/** The `im_clawbot_chats` storage domain: per-chat active session overrides. */
export const clawbotChatsDomain = defineDomain({
  name: 'im_clawbot_chats',
  version: 1,
  tables: { chats: domainTable<ImChatKey, ClawbotChatRegistry>(registrySchema) },
})

/** The `im_clawbot_chats` domain type. */
export type ClawbotChatsDomain = Domain<typeof clawbotChatsDomain>

/**
 * Answers `/new`, `/list`, `/rm` and `/switch` for ClawBot chats and routes overridden chats.
 *
 * One instance per plugin row; `handle` is its `im/message` waterfall listener.
 */
export class ClawbotCommands {
  private readonly strings: ClawbotStrings
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly ready: Promise<ClawbotChatsDomain>
  private settleReady!: (domain: ClawbotChatsDomain) => void
  private failReady!: (error: Error) => void
  private domain: ClawbotChatsDomain | undefined

  constructor(readonly ctx: Context, readonly config: ClawbotConnectorConfig) {
    this.strings = stringsOf(config.locale)
    this.ready = new Promise<ClawbotChatsDomain>((resolve, reject) => {
      this.settleReady = domain => resolve(domain)
      this.failReady = error => reject(error)
    })
    this.ready.catch(() => {})
  }

  /** Open the override registry; a failure or a stall rejects `ready` so the waterfall fails loud. */
  start(): Promise<void> {
    const settle = this.settleReady
    const fail = this.failReady
    const timeout = setTimeout(() => {
      fail(new Error('clawbot: chats registry open stalled past 15s'))
    }, 15_000)
    timeout.unref?.()
    return this.ctx.storageDomain.open(clawbotChatsDomain).then((domain) => {
      clearTimeout(timeout)
      this.domain = domain
      settle(domain)
    }, (error: unknown) => {
      clearTimeout(timeout)
      this.ctx.logger.error('clawbot: chats registry failed to open: %s', String(error))
      fail(error instanceof Error ? error : new Error(String(error)))
    })
  }

  /** Close the registry. */
  async dispose(): Promise<void> {
    await Promise.allSettled([...this.chains.values()])
    const domain = this.domain
    this.domain = undefined
    await domain?.close()
  }

  /**
   * Answer one admitted message, or pass it on.
   *
   * @param event - the waterfall argument.
   * @param next - the remaining listeners.
   * @returns the outcome.
   */
  async handle(event: ImMessageEvent, next: () => Promise<ImOutcome>): Promise<ImOutcome> {
    const { message } = event
    const chat = message.chat.key
    const command = message.command
    if (command !== undefined && message.addressed && BUILTINS.has(command.name)) {
      return this.serial(message.key, async () => {
        const domain = await this.ready
        const list = this.ctx.im.sessions.forChat(chat)
        const reply = await this.decide(command.name, command.rawInput, chat, list, message.key, domain.table('chats'))
        await event.reply(reply, { operationId: `${BY}:reply:${message.key}` })
        await this.nameSession(chat)
        return { kind: 'handled', by: BY }
      })
    }
    if (command === undefined && message.addressed) {
      const active = (await this.ready).table('chats').get(chat)?.active
      if (active !== undefined) {
        await this.serial(message.key, async () => {
          await this.ctx.im.sessions.deliver(active, {
            id: message.key,
            mode: 'steer',
            content: [message],
            trigger: message,
            media: true,
          })
        })
        await this.nameSession(chat)
        return { kind: 'handled', by: BY }
      }
    }
    const outcome = await next()
    await this.nameSession(chat)
    return outcome
  }

  // -------------------------------------------------------------------------------------------------------------

  /**
   * Give the chat's hosted session a readable title once, so the sidebar lists it by name instead of
   * "untitled". Best-effort: without a live session or a first user message the session stays untitled.
   *
   * @param chat - the chat whose session should carry a title.
   */
  private async nameSession(chat: ImChatKey): Promise<void> {
    const list = this.ctx.im.sessions.forChat(chat)
    const primary = list[0]
    if (primary === undefined) return
    const session = this.ctx.im.agentHost.live(primary.sessionId)?.session
    if (session === undefined) return
    const events = await session.readEvents()
    if (events.some(event => event.type === 'session/title')) return
    const first = events.find(event => event.type === 'user/message')
    if (first === undefined) return
    session.append('session/title', {
      title: this.titleFor(chat),
      messageSeqs: [first.seq],
      source: { kind: 'fallback' },
    })
  }

  /** Readable title of one chat: the bound bot's label under the platform name. */
  private titleFor(chat: ImChatKey): string {
    const appId = chat.startsWith('clawbot:') ? chat.slice('clawbot:'.length).split('|')[0] ?? chat : chat
    const label = this.ctx.imConnector.list().find(bot => bot.appId === appId)?.label
    return label === undefined ? this.strings.chatTitleFallback : `${this.strings.chatTitle} · ${label}`
  }

  /** Compute the reply of one command. */
  private async decide(
    name: string,
    rawInput: string,
    chat: ImChatKey,
    list: ImSessionRecord[],
    messageKey: string,
    table: ReturnType<ClawbotChatsDomain['table']>,
  ): Promise<string> {
    const index = Number.parseInt(rawInput.trim(), 10) - 1
    switch (name) {
      case 'new': {
        const primary = list[0]
        if (primary === undefined) return this.strings.noSession
        const key = `conversation:${chat}#n${Date.now()}`
        await this.ctx.im.sessions.ensure({
          key,
          owner: BY,
          composition: primary.composition,
          chat,
        })
        await table.put(chat, { active: key })
        return this.strings.created
      }
      case 'list': {
        if (list.length === 0) return this.strings.noSession
        const active = table.get(chat)?.active
        return [this.strings.listTitle, ...list.map((record, i) => {
          const mark = record.key === active ? this.strings.activeMark : ''
          return `${i + 1}. ${record.key} — ${record.composition.model}${mark}`
        })].join('\n')
      }
      case 'rm': {
        const target = list[index]
        if (target === undefined) return this.strings.invalidIndex
        await this.ctx.im.sessions.reset(target.key, '/rm', { operationId: `${BY}:${messageKey}`, expectedGeneration: target.generation })
        if (table.get(chat)?.active === target.key) await table.put(chat, {})
        return this.strings.removed
      }
      default: {
        const target = list[index]
        if (target === undefined) return this.strings.invalidIndex
        await table.put(chat, { active: target.key })
        return this.strings.switched
      }
    }
  }

  /** Run one message's flow behind any earlier call for the same message key. */
  private serial<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(key) ?? Promise.resolve()).then(task)
    const tail = run.catch(() => undefined)
    this.chains.set(key, tail)
    void tail.then(() => { if (this.chains.get(key) === tail) this.chains.delete(key) })
    return run
  }
}
