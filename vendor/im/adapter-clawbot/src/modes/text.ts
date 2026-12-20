/**
 * The `text` mode of the ClawBot adapter: base tags plus `img audio video file`. Text runs between media merge into
 * one `text_item` draft; every media element becomes its own draft, because the official 2.4.6 sender publishes text
 * and each attachment as separate `sendmessage` calls. Voice has no outbound branch upstream, so `<audio>` rides a
 * `file_item`.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/modes/text
 */

import { randomUUID } from 'node:crypto'
import { type Element } from '@deepseek-ai/satori-element'
import { defineMode, ElementRegistry, PlatformError, type LimitViolation, type Mode, type Prepared, type RenderContext, type ResourceKind, type ResourceRef, type SerializeContext } from '@deepseek-ai/cordis-plugin-im-core'
import type { ClawbotBot } from '../bot.ts'
import { aesKeyBase64 } from '../crypto.ts'
import type { IlinkItem } from '../client.ts'

/** Paragraph boundary inside the node stream. */
export interface BlockNode { kind: 'block' }

/** One media element: becomes its own `sendmessage` with one media item. */
export interface MediaNode {
  kind: 'media'
  tag: 'img' | 'audio' | 'video' | 'file'
  ref: ResourceRef
  /** File name carried by `file_item` / voice naming. */
  name?: string
  path: string
}

/** Platform node of the mode: a text fragment or a media. */
export type ClawbotNode = string | BlockNode | MediaNode

/** One platform message before resource resolution. */
export type ClawbotDraft =
  | { kind: 'text'; text: string }
  | { kind: 'media'; tag: MediaNode['tag']; ref: ResourceRef; name?: string }

/** One `sendmessage` request body. */
export interface ClawbotPayload {
  msg: {
    from_user_id: ''
    to_user_id: string
    client_id: string
    message_type: 2
    message_state: 2
    context_token?: string
    item_list: IlinkItem[]
  }
  base_info: Record<string, unknown>
}

export interface ClawbotTypes {
  node: ClawbotNode
  draft: ClawbotDraft
  payload: ClawbotPayload
}

export const BLOCK: BlockNode = Object.freeze({ kind: 'block' }) as BlockNode

const MEDIA_KIND: Record<MediaNode['tag'], ResourceKind> = { img: 'image', audio: 'audio', video: 'video', file: 'file' }

/** A block: boundary markers around the rendered children. */
function block(nodes: readonly ClawbotNode[]): ClawbotNode[] {
  return [BLOCK, ...nodes, BLOCK]
}

/**
 * Decode a percent-encoded URL basename back to the file name the caller wrote.
 *
 * @param value - a basename taken from a `file:` URL pathname.
 * @returns the decoded name, or the input when it is not valid percent encoding.
 */
export function decodeMediaName(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** The media node of one `img audio video file` element. */
function mediaNode(el: Element<'img' | 'audio' | 'video' | 'file'>, ctx: RenderContext<ClawbotTypes>): MediaNode {
  const attrs = el.attrs as { src: string; alt?: string; name?: string }
  const base = attrs.src.split('/').pop()
  const name = attrs.name ?? attrs.alt ?? (base === undefined ? undefined : decodeMediaName(base))
  return {
    kind: 'media',
    tag: el.type,
    ref: ctx.resource(MEDIA_KIND[el.type], attrs.src, name === undefined ? {} : { name }),
    ...(name === undefined ? {} : { name }),
    path: ctx.stableId(el),
  }
}

/** Join the text nodes of one run into paragraphs; `undefined` when nothing visible is left. */
function finishText(parts: readonly ClawbotNode[]): string | undefined {
  const paragraphs: string[] = []
  let current = ''
  const push = () => {
    const text = current.replace(/^\n+|\n+$/g, '')
    current = ''
    if (text.trim()) paragraphs.push(text)
  }
  for (const part of parts) {
    if (typeof part === 'string') current += part
    else if (part.kind === 'block') push()
  }
  push()
  return paragraphs.length ? paragraphs.join('\n') : undefined
}

/** The CDN media reference of an uploaded resource. */
function mediaRef(resolved: { key: string; extra?: unknown }): Record<string, unknown> {
  const extra = resolved.extra as { aesKeyHex?: string } | undefined
  return {
    encrypt_query_param: resolved.key,
    aes_key: aesKeyBase64(extra?.aesKeyHex ?? ''),
    encrypt_type: 1,
  }
}

/** `assemble`: text runs become one draft each, every media its own. */
function assemble(nodes: ClawbotNode[], _envelope: unknown, ctx: RenderContext<ClawbotTypes>): ClawbotDraft[] {
  const drafts: ClawbotDraft[] = []
  let run: ClawbotNode[] = []
  const flush = () => {
    const text = finishText(run)
    run = []
    if (text !== undefined) drafts.push({ kind: 'text', text })
  }
  for (const node of nodes) {
    if (typeof node !== 'string' && node.kind === 'media') {
      flush()
      drafts.push({ kind: 'media', tag: node.tag, ref: node.ref, ...node.name === undefined ? {} : { name: node.name } })
    } else run.push(node)
  }
  flush()
  if (drafts.length > 1) ctx.report.split += drafts.length - 1
  return drafts
}

/** `serialize`: one draft into one `sendmessage` body. */
function serialize(msg: Prepared<ClawbotDraft>, ctx: SerializeContext): ClawbotPayload {
  const draft = msg.draft
  let item: IlinkItem
  if (draft.kind === 'text') {
    item = { type: 1, text_item: { text: draft.text } }
  } else {
    const resolved = msg.resolved.get(draft.ref)
    if (!resolved) throw new Error(`clawbot: media ${draft.ref.kind} ${draft.ref.src} was not uploaded`)
    const extra = resolved.extra as { aesKeyHex?: string; size?: number; name?: string } | undefined
    const size = extra?.size ?? 0
    const name = decodeMediaName(extra?.name ?? draft.name ?? 'file')
    if (draft.tag === 'img') item = { type: 2, image_item: { media: mediaRef(resolved), mid_size: size } }
    else if (draft.tag === 'video') item = { type: 5, video_item: { media: mediaRef(resolved), video_size: size } }
    else item = { type: 4, file_item: { media: mediaRef(resolved), file_name: name, len: String(size) } }
  }
  const bot = ctx.bot as ClawbotBot
  const referrer = ctx.target.referrer as { contextToken?: string } | undefined
  const contextToken = referrer?.contextToken ?? bot.contextTokenFor(ctx.target.chat.id)
  if (!contextToken) {
    throw new PlatformError('invalid', `clawbot: no context token for chat ${ctx.target.chat.id}; a proactive send needs an inbound message from that chat first`)
  }
  return {
    msg: {
      from_user_id: '',
      to_user_id: ctx.target.chat.id,
      client_id: `dsh-clawbot-${randomUUID()}`,
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [item],
    },
    base_info: baseInfoOf(bot),
  }
}

/** The `base_info` object of one publication, from the bot configuration. */
function baseInfoOf(bot: ClawbotBot): Record<string, unknown> {
  return { channel_version: bot.config.channelVersion, bot_agent: bot.config.botAgent }
}

/** `check`: a text draft with nothing visible is a shape violation. */
function check(draft: ClawbotDraft): LimitViolation[] {
  return draft.kind === 'text' && !draft.text.trim()
    ? [{ kind: 'shape', message: 'clawbot: empty message content' }]
    : []
}

/** `diff`: a text prefix extension is an append; anything else replaces. */
function diff(prev: ClawbotDraft, next: ClawbotDraft): unknown[] | 'replace' {
  if (prev.kind === 'media' && next.kind === 'media') {
    return prev.tag === next.tag && prev.ref.src === next.ref.src ? [] : 'replace'
  }
  if (prev.kind !== 'text' || next.kind !== 'text') return 'replace'
  if (!next.text.startsWith(prev.text)) return 'replace'
  return next.text.length === prev.text.length ? [] : [{ append: next.text.slice(prev.text.length) }]
}

/**
 * Build the `text` mode.
 *
 * @returns the mode.
 */
export function createTextMode(): Mode<ClawbotTypes> {
  const elements = new ElementRegistry<ClawbotTypes>()
    .register('text', el => el.attrs.content)
    .register('p', (el, ctx) => block(ctx.render(el.children)))
    .register('br', () => '\n')
    .register('img', mediaNode)
    .register('audio', mediaNode)
    .register('video', mediaNode)
    .register('file', mediaNode)
  return defineMode<ClawbotTypes>()({ id: 'text', elements, limits: {}, assemble, serialize, diff, check })
}
