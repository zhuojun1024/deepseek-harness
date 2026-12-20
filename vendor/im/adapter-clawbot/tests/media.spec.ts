/**
 * Outbound media pipeline regressions: the CDN upload must use the protocol's PUT (a POST answers 405 and the bot
 * reads that as a platform refusal), and the ciphertext body carries the octet-stream content type.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Config, type ClawbotConfig } from '../src/config.ts'
import { IlinkClient } from '../src/client.ts'
import { uploadMedia } from '../src/media.ts'

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('uploadMedia CDN transport', () => {
  it('puts the ciphertext with the octet-stream content type', async () => {
    const config: ClawbotConfig = Config({ botToken: 'secret', ilinkBotId: 'bot-1' } as ClawbotConfig)
    const client = new IlinkClient(config)
    const calls: { url: string; method: string; contentType: string | null }[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      calls.push({ url: target, method: init?.method ?? 'GET', contentType: new Headers(init?.headers).get('content-type') })
      if (target.includes('getuploadurl')) {
        return new Response(JSON.stringify({ upload_full_url: 'https://cdn.test/upload' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (target.startsWith('https://cdn.test/upload')) {
        return new Response('', { status: 200, headers: { 'x-encrypted-param': 'PARAM' } })
      }
      throw new Error(`unexpected request ${target}`)
    }) as typeof globalThis.fetch
    const resolved = await uploadMedia(
      client,
      'user-1',
      { kind: 'file', src: 'local.pdf', meta: { name: 'local.pdf' } },
      {
        target: { chat: { id: 'user-1', type: 'direct' } },
        signal: new AbortController().signal,
        fetch: async () => ({ data: new Uint8Array([1, 2, 3]), name: 'local.pdf' }),
        cache: {},
      },
    )
    const put = calls.at(-1)
    expect(put?.method).toBe('PUT')
    expect(put?.contentType).toBe('application/octet-stream')
    expect(resolved.key).toBe('PARAM')
  })
})