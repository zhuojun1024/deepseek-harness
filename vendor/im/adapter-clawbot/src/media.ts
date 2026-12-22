/**
 * iLink media pipeline: the outbound AES-128-ECB upload (random keys, `getuploadurl`, CDN POST with the official
 * retry policy) and the inbound download + decrypt into a local file the resource fetcher can read. Secrets stay
 * out of every message built here.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/media
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrepareContext, ResolvedResource, ResourceKind, ResourceRef } from '@deepseek-ai/cordis-plugin-im-core'
import type { IlinkClient } from './client.ts'
import { DEFAULT_CDN_BASE_URL } from './config.ts'
import { decryptEcb, encodeHex, encryptEcb, md5Hex, randomHexKey } from './crypto.ts'
import { IlinkError } from './errors.ts'

/** CDN `UploadMediaType` enum per resource kind (2.6.6: 1=IMAGE, 2=VIDEO, 3=FILE, 4=VOICE). */
export const MEDIA_TYPE: Record<ResourceKind, number> = { image: 1, video: 2, file: 3, audio: 4 }

/** Attempts for one CDN POST on network errors and 5xx (official policy: at most 3). */
const CDN_ATTEMPTS = 3

/**
 * Upload one resource reference: encrypt under a fresh AES key, reserve a CDN slot, POST the ciphertext.
 *
 * @param client - the iLink client of the bot.
 * @param toUserId - peer user id of the publication.
 * @param ref - the resource placeholder.
 * @param ctx - prepare context; `fetch` reads the source bytes.
 * @returns the resolved CDN reference: `key` is the encrypted query param, `extra` carries the hex AES key and size.
 */
export async function uploadMedia(
  client: IlinkClient,
  toUserId: string,
  ref: ResourceRef,
  ctx: PrepareContext,
): Promise<ResolvedResource> {
  const fetched = await ctx.fetch(ref.src, ctx.signal)
  const raw = new Uint8Array(fetched.data)
  const aesKeyHex = randomHexKey()
  const filekey = randomHexKey()
  const encrypted = encryptEcb(raw, encodeHex(aesKeyHex))
  const slot = await client.getUploadUrl({
    toUserId,
    filekey,
    mediaType: MEDIA_TYPE[ref.kind],
    rawSize: raw.length,
    encryptedSize: encrypted.length,
    fileMd5: md5Hex(raw),
    aesKeyHex,
  }, ctx.signal)
  const cdn = slot.cdnBaseUrl ?? client.config.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL
  const url = slot.uploadFullUrl
    ?? `${cdn.replace(/\/+$/, '')}/upload?encrypted_query_param=${encodeURIComponent(slot.uploadParam ?? '')}&filekey=${filekey}`
  const param = await putCdn(url, encrypted, ctx.signal)
  return { key: param, extra: { aesKeyHex, size: raw.length, name: fetched.name ?? ref.meta.name } }
}

/**
 * POST the ciphertext: 4xx fails at once, network errors and 5xx retry up to {@link CDN_ATTEMPTS}.
 *
 * @param url - upload URL (full or joined).
 * @param body - ciphertext bytes.
 * @param signal - caller abort.
 * @returns the `x-encrypted-param` header, the download param of the message.
 */
async function putCdn(url: string, body: Uint8Array, signal: AbortSignal): Promise<string> {
  let last: unknown
  for (let attempt = 0; attempt < CDN_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: Buffer.from(body),
        signal,
      })
      if (response.status >= 400 && response.status < 500) {
        throw new IlinkError('invalid', `clawbot: CDN upload rejected with HTTP ${response.status}`, response.status)
      }
      if (!response.ok) throw new IlinkError('retryable', `clawbot: CDN upload HTTP ${response.status}`, response.status)
      const param = response.headers.get('x-encrypted-param')
      if (!param) throw new IlinkError('invalid', 'clawbot: CDN upload answered without x-encrypted-param', response.status)
      return param
    } catch (error) {
      if (error instanceof IlinkError && error.kind === 'invalid') throw error
      last = error
      if (signal.aborted) throw signal.reason ?? error
    }
  }
  throw new IlinkError('retryable', `clawbot: CDN upload failed after ${CDN_ATTEMPTS} attempts: ${last instanceof Error ? last.message : String(last)}`)
}

/**
 * Download and decrypt one inbound media blob into a local file.
 *
 * @param client - the iLink client (CDN base fallback).
 * @param media - the wire `CDNMedia` object; `full_url` wins over the joined download URL.
 * @param aesKeyRaw - decoded 16-byte AES key.
 * @param dest - destination file path.
 * @param maxBytes - inbound cap; exceeding it rejects.
 * @param signal - caller abort.
 * @returns the destination path.
 */
export async function downloadInboundMedia(
  client: IlinkClient,
  media: Record<string, unknown>,
  aesKeyRaw: Uint8Array,
  dest: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const fullUrl = typeof media.full_url === 'string' ? media.full_url : undefined
  const param = typeof media.encrypt_query_param === 'string' ? media.encrypt_query_param : undefined
  if (!fullUrl && !param) throw new IlinkError('invalid', 'clawbot: inbound media carries no download URL')
  const url = fullUrl ?? `${(client.config.cdnBaseUrl ?? DEFAULT_CDN_BASE_URL).replace(/\/+$/, '')}/download?encrypted_query_param=${encodeURIComponent(param!)}`
  const response = await fetch(url, { signal }).catch((error: unknown) => {
    throw new IlinkError('retryable', `clawbot: media download transport failed: ${error instanceof Error ? error.message : String(error)}`)
  })
  if (!response.ok) throw new IlinkError(response.status >= 500 ? 'retryable' : 'invalid', `clawbot: media download HTTP ${response.status}`, response.status)
  const cipher = new Uint8Array(await response.arrayBuffer())
  if (cipher.length > maxBytes) throw new IlinkError('limit', `clawbot: inbound media exceeds ${maxBytes} bytes`, undefined)
  await mkdir(join(dest, '..'), { recursive: true })
  await writeFile(dest, decryptEcb(cipher, aesKeyRaw))
  return dest
}

/**
 * The per-bot media directory under the system temp dir.
 *
 * @param botId - stable bot id.
 * @returns directory path (created on first write).
 */
export function mediaDir(botId: string): string {
  return join(tmpdir(), `dsh-clawbot-${botId.replace(/[^a-zA-Z0-9_-]/g, '_')}`)
}
