/**
 * The iLink media crypto: AES-128-ECB + PKCS#7 roundtrip, the wire MD5 vector and both inbound `aes_key`
 * encodings.
 */
import { describe, expect, it } from 'vitest'
import { aesKeyBase64, decodeAesKey, decryptEcb, encryptEcb, encodeHex, md5Hex, randomHexKey } from '../src/crypto.ts'

const KEY = encodeHex('000102030405060708090a0b0c0d0e0f')

describe('AES-128-ECB + PKCS#7', () => {
  it('roundtrips arbitrary payloads', () => {
    for (const size of [1, 15, 16, 31, 1000]) {
      const raw = new Uint8Array(Array.from({ length: size }, (_, i) => (i * 7 + size) % 256))
      expect(decryptEcb(encryptEcb(raw, KEY), KEY)).toEqual(raw)
    }
  })

  it('pads the ciphertext to a multiple of 16', () => {
    for (const size of [0, 1, 16, 17]) {
      const raw = new Uint8Array(size)
      expect(encryptEcb(raw, KEY).length).toBe(Math.ceil((size + 1) / 16) * 16)
    }
  })
})

describe('md5Hex', () => {
  it('matches the published vectors', () => {
    expect(md5Hex(new Uint8Array(0))).toBe('d41d8cd98f00b204e9800998ecf8427e')
    expect(md5Hex(new Uint8Array([97, 98, 99]))).toBe('900150983cd24fb0d6963f7d28e17f72')
  })
})

describe('decodeAesKey', () => {
  it('accepts base64 of 16 raw bytes', () => {
    const wire = Buffer.from(KEY).toString('base64')
    expect(decodeAesKey(wire)).toEqual(KEY)
  })

  it('accepts base64 of a 32-character hex string', () => {
    const hex = randomHexKey()
    expect(decodeAesKey(aesKeyBase64(hex))).toEqual(encodeHex(hex))
  })

  it('rejects an unrecognized encoding', () => {
    expect(() => decodeAesKey(Buffer.from('too short').toString('base64'))).toThrow(/unrecognized aes_key/)
  })
})