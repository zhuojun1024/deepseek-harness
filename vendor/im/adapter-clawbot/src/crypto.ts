/**
 * iLink media crypto: AES-128-ECB with PKCS#7 padding, the key encodings the wire uses, and the random keys of an
 * upload. Never logs keys or ciphertext params.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/crypto
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/**
 * Encrypt `raw` with AES-128-ECB + PKCS#7 under `key` (16 bytes).
 *
 * @param raw - plaintext bytes.
 * @param key - 16-byte AES key.
 * @returns the ciphertext, padded to a multiple of 16.
 */
export function encryptEcb(raw: Uint8Array, key: Uint8Array): Uint8Array {
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(key), null)
  return new Uint8Array(Buffer.concat([cipher.update(Buffer.from(raw)), cipher.final()]))
}

/**
 * Decrypt `cipher` with AES-128-ECB + PKCS#7 under `key` (16 bytes).
 *
 * @param cipher - ciphertext bytes.
 * @param key - 16-byte AES key.
 * @returns the plaintext bytes.
 */
export function decryptEcb(cipher: Uint8Array, key: Uint8Array): Uint8Array {
  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(key), null)
  return new Uint8Array(Buffer.concat([decipher.update(Buffer.from(cipher)), decipher.final()]))
}

/**
 * MD5 hex of `bytes`, the `getuploadurl` integrity field.
 *
 * @param bytes - the payload.
 * @returns lowercase hex digest.
 */
export function md5Hex(bytes: Uint8Array): string {
  return createHash('md5').update(Buffer.from(bytes)).digest('hex')
}

/**
 * A random 16-byte key as 32 hex characters (the wire encoding of upload keys).
 *
 * @returns hex key.
 */
export function randomHexKey(): string {
  return randomBytes(16).toString('hex')
}

/**
 * Decode 32 hex characters into raw key bytes.
 *
 * @param hex - 32 hex characters.
 * @returns 16 raw bytes.
 */
export function encodeHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, 'hex'))
}

/**
 * The `CDNMedia.aes_key` encoding of a hex key: base64 of its 32 characters.
 *
 * @param hex - 32 hex characters.
 * @returns base64 string.
 */
export function aesKeyBase64(hex: string): string {
  return Buffer.from(hex, 'ascii').toString('base64')
}

/**
 * Decode a wire `aes_key` that arrives either as base64 of 16 raw bytes or as base64 of a 32-character hex string.
 *
 * @param value - the wire field.
 * @returns 16 raw key bytes.
 * @throws Error when neither encoding yields 16 bytes.
 */
export function decodeAesKey(value: string): Uint8Array {
  const raw = Buffer.from(value, 'base64')
  if (raw.length === 16) return new Uint8Array(raw)
  if (raw.length === 32) {
    const hex = raw.toString('ascii')
    if (/^[0-9a-fA-F]{32}$/.test(hex)) return new Uint8Array(Buffer.from(hex, 'hex'))
  }
  throw new Error('clawbot: unrecognized aes_key encoding')
}
