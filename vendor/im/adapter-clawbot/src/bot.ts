/**
 * The ClawBot adapter: an iLink long poll feeds inbound messages into intake, outbound publications go through
 * `sendmessage`, and media through the AES upload pipeline. The poll loop is one run controller: `connect` opens it,
 * `disconnect` aborts it and settles intake, client timeouts are normal control flow, and auth failures take the bot
 * offline instead of spinning.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/bot
 */

import {
  Adapter, type Mode, type PlatformError, type PrepareContext, type ResolvedResource, type ResourceKind,
  type ResourceRef, type SendContext, type SentPart, type Target,
} from '@deepseek-ai/cordis-plugin-im-core'
import { PlatformError as PlatformErrorClass } from '@deepseek-ai/cordis-plugin-im-core'
import type { Context } from '@deepseek-ai/cordis'
import { Config, type ClawbotConfig } from './config.ts'
import { IlinkClient } from './client.ts'
import { messageSession } from './decode.ts'
import { classifyIlink, IlinkError } from './errors.ts'
import { uploadMedia } from './media.ts'
import { createTextMode, type ClawbotPayload, type ClawbotTypes } from './modes/text.ts'

/** One poll run: the abort controller of the loop and the serialized intake chain. */
interface Run {
  controller: AbortController
  intake: Promise<void>
}

/**
 * The WeChat ClawBot (iLink) adapter.
 */
export class ClawbotBot extends Adapter<ClawbotConfig, { text: Mode<ClawbotTypes> }> {
  static readonly Config = Config

  readonly client: IlinkClient
  readonly modes = { text: createTextMode() }
  readonly modeOrder = ['text'] as const

  private run: Run | undefined
  private cursor = ''
  private suggestTimeoutMs?: number
  private readonly contexts = new Map<string, string>()

  constructor(ctx: Context, config: ClawbotConfig) {
    super(ctx, config, { id: `clawbot:${config.ilinkBotId}`, platform: 'weixin', adapter: 'clawbot' })
    this.client = new IlinkClient(config)
    this.selfId = config.ilinkBotId
  }

  override async connect(): Promise<void> {
    const run: Run = { controller: new AbortController(), intake: Promise.resolve() }
    this.run = run
    this.online()
    await this.client.notify('start', run.controller.signal).catch((error: unknown) => {
      this.ctx.logger.warn(`[${this.id}] notifyStart failed (best effort): ${error instanceof Error ? error.message : String(error)}`)
    })
    void this.poll(run)
  }

  override async disconnect(): Promise<void> {
    const run = this.run
    this.run = undefined
    if (!run) {
      this.offline()
      return
    }
    run.controller.abort()
    await run.intake.catch(() => undefined)
    await this.client.notify('stop').catch((error: unknown) => {
      this.ctx.logger.warn(`[${this.id}] notifyStop failed (best effort): ${error instanceof Error ? error.message : String(error)}`)
    })
    this.offline()
  }

  /**
   * Remember the context token of the newest inbound message of `chat`; proactive sends fall back to it when the
   * send target carries no referrer.
   * @param chat - id of the chat.
   * @param contextToken - token of the inbound message.
   */
  rememberContext(chat: string, contextToken: string): void {
    this.contexts.set(chat, contextToken)
  }

  /**
   * The cached context token of `chat`; `undefined` before the first inbound message of that chat.
   * @param chat - id of the chat.
   * @returns the cached token, or `undefined`.
   */
  contextTokenFor(chat: string): string | undefined {
    return this.contexts.get(chat)
  }

  /** The long-poll loop: cursor discipline, intake serialization and the failure backoff. */
  private async poll(run: Run): Promise<void> {
    const signal = run.controller.signal
    let retries = 0
    while (!signal.aborted && this.run === run) {
      try {
        const page = await this.client.getUpdates(this.cursor, signal, this.suggestTimeoutMs)
        if (page.getUpdatesBuf) this.cursor = page.getUpdatesBuf
        if (page.longpollingTimeoutMs !== undefined && page.longpollingTimeoutMs > 0) this.suggestTimeoutMs = page.longpollingTimeoutMs
        retries = 0
        this.online()
        const msgs = page.msgs
        if (msgs.length) {
          run.intake = run.intake.then(async () => {
            for (const msg of msgs) {
              if (signal.aborted || this.run !== run) return
              const session = await messageSession(this, msg, signal)
              if (session) await this.receive(session)
            }
          }).catch((error: unknown) => {
            this.ctx.logger.warn(`[${this.id}] intake failed`, error)
          })
        }
      } catch (error) {
        if (signal.aborted || this.run !== run) return
        const kind = classifyIlink(error)
        if (kind === 'auth') {
          this.offline(error)
          return
        }
        this.ctx.logger.warn(`[${this.id}] poll failed (${kind}): ${error instanceof Error ? error.message : String(error)}`)
        const wait = Math.min(this.config.backoffBaseMs * 2 ** retries, this.config.backoffMaxMs)
        retries += 1
        await abortableWait(wait, signal)
      }
    }
  }

  override resourceScope(target: Target, _kind: ResourceKind, _ref?: ResourceRef): string {
    return target.chat.id
  }

  override async upload(ref: ResourceRef, scope: string, ctx: PrepareContext): Promise<ResolvedResource> {
    return uploadMedia(this.client, scope, ref, ctx)
  }

  override async sendPayload(payload: unknown, target: Target, ctx: SendContext): Promise<SentPart> {
    const body = payload as ClawbotPayload
    await this.client.sendMessage(body.msg as Record<string, unknown>, ctx.options.signal)
    const type = body.msg.item_list[0]?.type ?? 1
    const kind = type === 2 ? 'image' : type === 5 ? 'video' : type === 4 ? 'file' : type === 3 ? 'audio' : 'text'
    return { id: body.msg.client_id, kind, time: Date.now(), referrer: target.referrer }
  }

  override classify(error: unknown): PlatformError {
    if (error instanceof IlinkError) {
      const kind = error.kind === 'auth' ? 'permission' : error.kind === 'rate-limit' ? 'rate-limit' : error.kind
      const code = error.ret ?? error.errcode
      return new PlatformErrorClass(kind, error.message, { ...(code === undefined ? {} : { code }), cause: error })
    }
    return new PlatformErrorClass('invalid', error instanceof Error ? error.message : String(error), { cause: error })
  }
}

/**
 * Wait `ms`, resolving early when the run aborts (an aborted poll is a stop, not an error).
 *
 * @param ms - wait length.
 * @param signal - run abort.
 */
function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}
