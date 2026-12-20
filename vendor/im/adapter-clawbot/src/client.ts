/**
 * The iLink HTTP client: QR pairing, the `getupdates` long poll, `sendmessage`, typing, `getuploadurl` and the
 * lifecycle notices. Every business request carries the 2.4.6 public headers and `base_info`; success is
 * HTTP 2xx + parseable JSON + `ret`/`errcode` zero or absent, never HTTP 200 alone. Logs carry codes and errmsg
 * only — never the token, ticket, context token, CDN params or AES keys.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/client
 */

import { randomBytes } from 'node:crypto'
import type { ClawbotConfig } from './config.ts'
import { trimHost } from './config.ts'
import { IlinkError } from './errors.ts'

/** One QR pairing ticket from `get_bot_qrcode`. */
export interface QrTicket {
  /** Short-lived pairing credential; sensitive, never logged. */
  qrcode: string
  /** QR page or image URL (`qrcode_img_content` is a URL, not base64 pixels). */
  qrcodeImgContent?: string
}

/** One `get_qrcode_status` answer. */
export interface QrStatus {
  /** `wait` / `scaned` / `scaned_but_redirect` / `binded_redirect` / `need_verifycode` / `verify_code_blocked` / `confirmed` / `expired`. */
  status: string
  /** Present on `confirmed`. */
  botToken?: string
  /** Present on `confirmed`; the account identity that may change between pairings. */
  ilinkBotId?: string
  /** Present on `confirmed`. */
  ilinkUserId?: string
  /** Business host switch on `confirmed`. */
  baseUrl?: string
  /** Redirect host after `scaned_but_redirect`. */
  redirectHost?: string
  /** Verification code after `need_verifycode`. */
  verifyCode?: string
}

/** One page of the `getupdates` long poll. */
export interface UpdatesPage {
  msgs: IlinkMessage[]
  /** Next cursor; replace the stored one only when non-empty. */
  getUpdatesBuf?: string
  /** Server-suggested client timeout of the next poll. */
  longpollingTimeoutMs?: number
}

/** One inbound or outbound message envelope (fields optional per direction). */
export interface IlinkMessage {
  seq?: number
  message_id?: number | string
  from_user_id?: string
  to_user_id?: string
  client_id?: string
  create_time_ms?: number
  message_type?: number
  message_state?: number
  context_token?: string
  item_list?: IlinkItem[]
  group_id?: string
  session_id?: string
  run_id?: string
}

/** One `item_list` entry; unknown types must not be read as text. */
export interface IlinkItem {
  type: number
  text_item?: { text?: string }
  image_item?: Record<string, unknown>
  voice_item?: Record<string, unknown>
  file_item?: Record<string, unknown>
  video_item?: Record<string, unknown>
}

/** Parameters of `getuploadurl` (2.6.6 wire names). */
export interface UploadUrlRequest {
  toUserId: string
  /** 16-byte random file key, hex. */
  filekey: string
  /** Media type enum: 1=image, 2=video, 3=file, 4=voice. */
  mediaType: number
  /** Plaintext byte count. */
  rawSize: number
  /** Ciphertext byte count (PKCS#7 padded). */
  encryptedSize: number
  /** Plaintext MD5 hex. */
  fileMd5: string
  /** 16-byte AES key, hex. */
  aesKeyHex: string
}

/** Answer of `getuploadurl`. */
export interface UploadUrl {
  uploadParam?: string
  uploadFullUrl?: string
  cdnBaseUrl?: string
}

/**
 * The iLink client of one paired bot.
 */
export class IlinkClient {
  constructor(readonly config: ClawbotConfig) {}

  private host(): string {
    return trimHost(this.config.baseUrl)
  }

  /** Public app headers every request carries. */
  private appHeaders(auth: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'AuthorizationType': 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(randomBytes(4).readUInt32BE(0).toString(10), 'ascii').toString('base64'),
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': String(this.config.clientVersion),
    }
    if (auth) headers.Authorization = `Bearer ${this.config.botToken}`
    return headers
  }

  private baseInfo(): Record<string, unknown> {
    return { channel_version: this.config.channelVersion, bot_agent: this.config.botAgent }
  }

  /**
   * POST one business route and validate the envelope; throws {@link IlinkError} on any failure.
   *
   * @param path - route under `/ilink/bot`.
   * @param body - request body; `base_info` is appended when absent.
   * @param options - auth header presence and timeout.
   * @returns the parsed response JSON.
   */
  async post<T = Record<string, unknown>>(path: string, body: Record<string, unknown>, options: { auth?: boolean; timeoutMs?: number; signal?: AbortSignal | undefined } = {}): Promise<T> {
    const auth = options.auth ?? true
    const payload = { ...body, base_info: body.base_info ?? this.baseInfo() }
    const signal = options.signal
    const response = await fetch(`${this.host()}/ilink/bot/${path}`, {
      method: 'POST',
      headers: this.appHeaders(auth),
      body: JSON.stringify(payload),
      signal: signal ?? AbortSignal.timeout(options.timeoutMs ?? this.config.requestTimeoutMs),
    }).catch((error: unknown) => { throw new IlinkError('retryable', `clawbot: ${path} transport failed: ${message(error)}`) })
    return this.validate<T>(path, response)
  }

  /**
   * GET one route with the app headers only (QR status needs no token).
   *
   * @param path - route with query string.
   * @param options - timeout and caller signal.
   * @returns the parsed response JSON.
   */
  async get<T = Record<string, unknown>>(path: string, options: { timeoutMs?: number; signal?: AbortSignal | undefined } = {}): Promise<T> {
    const response = await fetch(`${this.host()}/ilink/bot/${path}`, {
      method: 'GET',
      headers: { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String(this.config.clientVersion) },
      signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? this.config.requestTimeoutMs),
    }).catch((error: unknown) => { throw new IlinkError('retryable', `clawbot: ${path} transport failed: ${message(error)}`) })
    return this.validate<T>(path, response)
  }

  private async validate<T>(path: string, response: Response): Promise<T> {
    const text = await response.text().catch(() => '')
    let json: Record<string, unknown> = {}
    try { json = text ? JSON.parse(text) as Record<string, unknown> : {} } catch { json = {} }
    const ret = typeof json.ret === 'number' ? json.ret : undefined
    const errcode = typeof json.errcode === 'number' ? json.errcode : undefined
    if (!response.ok) {
      const kind = response.status === 401 || response.status === 403 ? 'auth' : response.status === 429 ? 'rate-limit' : response.status >= 500 ? 'retryable' : 'invalid'
      throw new IlinkError(kind, `clawbot: ${path} HTTP ${response.status}${errmsgOf(json)}`, response.status, ret, errcode)
    }
    if ((ret !== undefined && ret !== 0) || (errcode !== undefined && errcode !== 0)) {
      throw new IlinkError('invalid', `clawbot: ${path} ret=${ret ?? 'absent'} errcode=${errcode ?? 'absent'}${errmsgOf(json)}`, response.status, ret, errcode)
    }
    return json as T
  }

  /**
   * Request a pairing QR (`bot_type=3`, POST-first per 2.4.6).
   *
   * @param localTokenList - recent bot tokens of this host, at most 10.
   * @param signal - caller abort.
   * @returns the pairing ticket.
   */
  async getQrcode(localTokenList: string[], signal?: AbortSignal): Promise<QrTicket> {
    const json = await this.post<Record<string, unknown>>('get_bot_qrcode?bot_type=3', { local_token_list: localTokenList }, { auth: false, signal })
    const img = typeof json.qrcode_img_content === 'string' ? json.qrcode_img_content : undefined
    return { qrcode: String(json.qrcode ?? ''), ...(img === undefined ? {} : { qrcodeImgContent: img }) }
  }

  /**
   * Long-poll the pairing status once (35 s server side).
   *
   * @param qrcode - pairing credential from {@link IlinkClient.getQrcode}.
   * @param verifyCode - code after `need_verifycode`.
   * @param signal - caller abort.
   * @returns the status answer.
   */
  async getQrcodeStatus(qrcode: string, verifyCode?: string, signal?: AbortSignal): Promise<QrStatus> {
    const query = `get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}${verifyCode ? `&verify_code=${encodeURIComponent(verifyCode)}` : ''}`
    const json = await this.get<Record<string, unknown>>(query, { timeoutMs: this.config.pollTimeoutMs, signal })
    return {
      status: String(json.status ?? ''),
      ...pick(json, 'bot_token', 'botToken'),
      ...pick(json, 'ilink_bot_id', 'ilinkBotId'),
      ...pick(json, 'ilink_user_id', 'ilinkUserId'),
      ...pick(json, 'baseurl', 'baseUrl'),
      ...pick(json, 'redirect_host', 'redirectHost'),
      ...pick(json, 'verify_code', 'verifyCode'),
    }
  }

  /**
   * One `getupdates` long poll with the stored cursor.
   *
   * @param cursor - stored `get_updates_buf`; empty string on first poll.
   * @param signal - caller abort; a client timeout is normal control flow, not a business failure.
   * @returns the page.
   */
  async getUpdates(cursor: string, signal?: AbortSignal, timeoutMs?: number): Promise<UpdatesPage> {
    const json = await this.post<Record<string, unknown>>('getupdates', { get_updates_buf: cursor }, { signal, timeoutMs: timeoutMs ?? this.config.pollTimeoutMs })
    const msgs = Array.isArray(json.msgs) ? json.msgs as IlinkMessage[] : []
    const buf = typeof json.get_updates_buf === 'string' ? json.get_updates_buf : undefined
    const timeout = typeof json.longpolling_timeout_ms === 'number' ? json.longpolling_timeout_ms : undefined
    return {
      msgs,
      ...(buf === undefined ? {} : { getUpdatesBuf: buf }),
      ...(timeout === undefined ? {} : { longpollingTimeoutMs: timeout }),
    }
  }

  /**
   * Send one message envelope (`msg` + `base_info`).
   *
   * @param msg - the outbound envelope; `client_id` must be fresh per send.
   * @param signal - caller abort.
   */
  async sendMessage(msg: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    await this.post('sendmessage', { msg }, { signal })
  }

  /**
   * Fetch the typing ticket of one peer.
   *
   * @param userId - peer user id.
   * @param contextToken - current inbound context token when replying.
   * @param signal - caller abort.
   * @returns the base64 ticket.
   */
  async getTypingTicket(userId: string, contextToken?: string, signal?: AbortSignal): Promise<string> {
    const json = await this.post<Record<string, unknown>>('getconfig', { ilink_user_id: userId, ...(contextToken ? { context_token: contextToken } : {}) }, { signal })
    return String(json.typing_ticket ?? '')
  }

  /**
   * Report the typing state of one peer.
   *
   * @param userId - peer user id.
   * @param ticket - ticket from {@link IlinkClient.getTypingTicket}.
   * @param status - `1` typing, `2` cancel.
   * @param signal - caller abort.
   */
  async sendTyping(userId: string, ticket: string, status: 1 | 2, signal?: AbortSignal): Promise<void> {
    await this.post('sendtyping', { ilink_user_id: userId, typing_ticket: ticket, status }, { signal })
  }

  /**
   * Reserve a CDN upload slot.
   *
   * @param request - sizes, md5, media type and the hex AES key.
   * @param signal - caller abort.
   * @returns the upload param and, when given, the full upload URL.
   */
  async getUploadUrl(request: UploadUrlRequest, signal?: AbortSignal): Promise<UploadUrl> {
    const json = await this.post<Record<string, unknown>>('getuploadurl', {
      filekey: request.filekey,
      media_type: request.mediaType,
      to_user_id: request.toUserId,
      rawsize: request.rawSize,
      rawfilemd5: request.fileMd5,
      filesize: request.encryptedSize,
      no_need_thumb: true,
      aeskey: request.aesKeyHex,
    }, { signal })
    return {
      ...pick(json, 'upload_param', 'uploadParam'),
      ...pick(json, 'upload_full_url', 'uploadFullUrl'),
      ...pick(json, 'cdn_base_url', 'cdnBaseUrl'),
    }
  }

  /**
   * Best-effort lifecycle notice; failures never block the message loop.
   *
   * @param kind - `start` or `stop`.
   * @param signal - caller abort.
   */
  async notify(kind: 'start' | 'stop', signal?: AbortSignal): Promise<void> {
    await this.post(`msg/notify${kind}`, {}, { signal })
  }
}

/** Server errmsg suffix of an envelope error, empty when absent. */
function errmsgOf(json: Record<string, unknown>): string {
  return typeof json.errmsg === 'string' && json.errmsg ? ` errmsg=${json.errmsg}` : ''
}

/** One optional string field as a conditional spread key, keeping exact-optional objects clean. */
function pick(json: Record<string, unknown>, wire: string, key: string): Record<string, string> {
  const value = json[wire]
  return typeof value === 'string' ? { [key]: value } : {}
}

/** Message of a thrown value. */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
