/**
 * Behaviour of the ClawBot command layer: the built-in gate, `/new` `/list` `/rm` `/switch`, the active-session
 * override routing, the core's redelivery contract and the locale switch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalize } from '@deepseek-ai/satori-element'
import type { ImSessionRecord, ImSessionSpec } from '@deepseek-ai/dsh-im/src/api.ts'
import { ImChatKey } from '@deepseek-ai/dsh-im/src/api.ts'
import { BY } from '../src/commands.ts'
import { COMPOSITION } from '../../im/tests/support/sessions-harness.ts'
import {
  bootClawbot, cleanAll, inbound, CHAT, type ClawbotHarness,
} from './support/harness.ts'

afterEach(cleanAll)

const CHAT_KEY = ImChatKey('fake:bot', CHAT.id)

/** The dispatcher session of the test chat. */
function spec(patch: Partial<ImSessionSpec> = {}): ImSessionSpec {
  return {
    key: 'im:dispatcher',
    owner: 'dispatcher',
    composition: COMPOSITION,
    chat: CHAT_KEY,
    ...patch,
  }
}

/** Ensure the dispatcher session of the test chat. */
async function ensureShared(harness: ClawbotHarness, patch: Partial<ImSessionSpec> = {}): Promise<ImSessionRecord> {
  return harness.base.host.ensure(spec(patch))
}

/** The text of the last reply when it is one string. */
function text(harness: ClawbotHarness): string {
  const content = harness.replies.at(-1)?.content
  if (content === undefined) throw new Error('the plugin did not reply')
  const lines = String(content).split('\n')
  expect(lines.length).toBeGreaterThan(0)
  return String(content)
}

/** The lines of the last reply. */
function lines(harness: ClawbotHarness): string[] {
  const content = harness.replies.at(-1)?.content
  if (content === undefined) throw new Error('the plugin did not reply')
  return String(content).split('\n')
}

/** The active override row of the test chat, read from the durable registry. */
function activeOf(harness: ClawbotHarness): string | undefined {
  return harness.base.pool.media.get('im_clawbot_chats')?.tables.get('chats')?.get(CHAT_KEY)?.active
}

/** The `session/title` events of one session, as written by the naming step. */
function titlesOf(harness: ClawbotHarness, sessionId: ImSessionRecord['sessionId']): Array<{ title: string }> {
  const session = harness.base.agents.live(sessionId)?.session
  return (session?.snapshotEvents() ?? []).filter(event => event.type === 'session/title').map(event => event.data)
}

describe('routing', () => {
  it('passes unknown commands on to the next listener', async () => {
    const harness = await bootClawbot()
    const unknown = inbound('/stop now')
    await harness.receive(unknown)
    expect(harness.outcome(unknown.id)).toEqual({ kind: 'ignored' })
    expect(harness.replies).toEqual([])
  })

  it('registers the clawbot platform through the connector', async () => {
    const harness = await bootClawbot()
    expect(harness.platforms).toHaveLength(1)
    expect(harness.platforms[0]).toMatchObject({ id: 'clawbot' })
  })

  it('names the chat session once with the bound bot label', async () => {
    const harness = await bootClawbot()
    const record = await ensureShared(harness)
    await harness.receive(inbound('/switch 1'))
    await harness.receive(inbound('你好'))
    expect(titlesOf(harness, record.sessionId).map(t => t.title)).toEqual(['微信 · 卓君'])
    await harness.receive(inbound('还在吗'))
    expect(titlesOf(harness, record.sessionId)).toHaveLength(1)
  })

  it('records its outcome so a redelivery of the same event does not run again', async () => {
    const harness = await bootClawbot()
    await ensureShared(harness)
    const message = inbound('/list')
    await harness.receive(message)
    expect(harness.outcome(message.id)).toMatchObject({ kind: 'handled', by: BY })
    expect(harness.replies).toHaveLength(1)

    await harness.receive(message)
    expect(harness.replies).toHaveLength(1)
  })

  it('passes plain messages on while no override is active', async () => {
    const harness = await bootClawbot()
    await ensureShared(harness)
    const plain = inbound('hello there')
    await harness.receive(plain)
    expect(harness.outcome(plain.id)).toEqual({ kind: 'ignored' })
    expect(harness.replies).toEqual([])
  })
})

describe('/new and the override', () => {
  it('creates a session, marks it active and routes later messages to it', async () => {
    const harness = await bootClawbot()
    const primary = await ensureShared(harness)
    const message = inbound('/new')
    await harness.receive(message)
    expect(text(harness)).toBe('已新建会话并切换。')
    const created = harness.base.created.at(-1)
    expect(created?.key).toContain(`conversation:${CHAT_KEY}#n`)
    expect(created?.owner).toBe(BY)
    expect(activeOf(harness)).toBe(created?.key)

    const deliver = vi.spyOn(harness.base.host, 'deliver')
    const followUp = inbound('keep going')
    await harness.receive(followUp)
    expect(deliver).toHaveBeenCalledWith(created?.key, expect.objectContaining({ mode: 'steer', media: true }))
    expect(harness.outcome(followUp.id)).toMatchObject({ kind: 'handled', by: BY })
    expect(primary.key).toBe('im:dispatcher')
  })

  it('reports when the chat has no session yet', async () => {
    const harness = await bootClawbot()
    await harness.receive(inbound('/new'))
    expect(text(harness)).toBe('该聊天还没有会话。')
  })

  it('switches the active session and routes to it', async () => {
    const harness = await bootClawbot()
    await ensureShared(harness)
    await harness.receive(inbound('/new'))
    const created = harness.base.created.at(-1)!
    await harness.receive(inbound('/switch 1'))
    expect(text(harness)).toBe('已切换到该会话，后续消息将进入它。')
    expect(activeOf(harness)).toBe('im:dispatcher')
    expect(created.key).not.toBe(activeOf(harness))
  })
})

describe('/list', () => {
  it('numbers the sessions of the chat and marks the active one', async () => {
    const harness = await bootClawbot()
    await ensureShared(harness)
    await harness.receive(inbound('/new'))
    const created = harness.base.created.at(-1)!
    await harness.receive(inbound('/list'))
    const listed = lines(harness)
    expect(listed[0]).toBe('会话列表：')
    expect(listed[1]).toContain('im:dispatcher')
    expect(listed[2]).toContain(created.key)
    expect(listed[2]).toContain('（当前）')
    expect(listed[1]).not.toContain('（当前）')
  })
})

describe('/rm', () => {
  it('resets the numbered session and clears the active override', async () => {
    const harness = await bootClawbot()
    await ensureShared(harness)
    await harness.receive(inbound('/new'))
    const created = harness.base.created.at(-1)!
    await harness.receive(inbound('/rm 2'))
    expect(text(harness)).toBe('已重置该会话。')
    expect(harness.base.resets).toEqual([{ record: created, reason: '/rm' }])
    expect(activeOf(harness)).toBeUndefined()
  })

  it('keeps a non-active reset and reports an invalid number', async () => {
    const harness = await bootClawbot()
    await ensureShared(harness)
    await harness.receive(inbound('/rm 9'))
    expect(text(harness)).toBe('编号无效。')
    expect(harness.base.resets).toEqual([])
  })
})

describe('locale', () => {
  it('answers in English when configured', async () => {
    const harness = await bootClawbot({ locale: 'en' })
    await ensureShared(harness)
    await harness.receive(inbound('/new'))
    expect(text(harness)).toBe('Created a new session and switched to it.')
    await harness.receive(inbound('/list'))
    expect(lines(harness)[0]).toBe('Sessions:')
    await harness.receive(inbound('/switch 1'))
    expect(text(harness)).toBe('Switched to that session; later messages go to it.')
    await harness.receive(inbound('/rm 9'))
    expect(text(harness)).toBe('Invalid number.')
  })
})

describe('lifecycle', () => {
  it('keeps the override registry across a restart and closes it on dispose', async () => {
    const first = await bootClawbot()
    await ensureShared(first)
    await first.receive(inbound('/new'))
    const created = first.base.created.at(-1)!
    expect(activeOf(first)).toBe(created.key)
    const pool = first.base.pool
    const root = first.base.root
    await first.close()

    const second = await bootClawbot({ pool, root })
    expect(activeOf(second)).toBe(created.key)
    await second.receive(inbound('/list'))
    expect(lines(second).at(-1)).toContain('（当前）')
  })

  it('normalizes the reply content as satori fragments', async () => {
    const harness = await bootClawbot()
    await ensureShared(harness)
    await harness.receive(inbound('/list'))
    expect(normalize(harness.replies.at(-1)!.content).children.map(String).join('')).toContain('会话列表：')
  })
})
