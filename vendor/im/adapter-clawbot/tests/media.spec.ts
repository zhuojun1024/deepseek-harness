/**
 * Outbound media pipeline regressions per 2.6.6/2.9.1: the `getuploadurl` body carries the wire field names
 * (filekey/rawsize/rawfilemd5/filesize/aeskey, media_type 3=FILE), the ciphertext reaches the CDN with a POST
 * and the octet-stream content type, and the 200 `x-encrypted-param` becomes the resolved key.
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
    const calls: { url: string; method: string; contentType: string | null; body: string | undefined }[] = []
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url)
      calls.push({ url: target, method: init?.method ?? 'GET', contentType: new Headers(init?.headers).get('content-type'), body: typeof init?.body === 'string' ? init.body : undefined })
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
        cache: { get: () => undefined, set: () => {} },
      },
    )
    const upload = calls.at(-1)
    expect(upload?.method).toBe('POST')
    expect(upload?.contentType).toBe('application/octet-stream')
    expect(resolved.key).toBe('PARAM')
    const request = calls.find((call) => call.url.includes('getuploadurl'))
    const wire = JSON.parse(request?.body ?? '{}') as Record<string, unknown>
    expect(wire).toMatchObject({ filekey: expect.any(String), media_type: 3, rawsize: 3, filesize: 16, no_need_thumb: true })
    expect(wire.rawfilemd5).toMatch(/^[0-9a-f]{32}$/)
    expect(wire.aeskey).toMatch(/^[0-9a-f]{32}$/)
  })
})
