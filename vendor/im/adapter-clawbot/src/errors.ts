/**
 * iLink error taxonomy: one error type carrying the wire codes, mapped to the core platform taxonomy by the bot.
 * Secrets stay out: only codes and the server `errmsg` travel, never tokens or keys.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/errors
 */

/** Kinds the adapter recognizes, mapped onto {@link PlatformErrorKind} by `ClawbotBot.classify`. */
export type IlinkErrorKind = 'auth' | 'rate-limit' | 'retryable' | 'invalid' | 'limit' | 'fatal'

/** One failed iLink call: HTTP status plus the wire codes of the response envelope. */
export class IlinkError extends Error {
  constructor(
    readonly kind: IlinkErrorKind,
    message: string,
    readonly status?: number,
    readonly ret?: number,
    readonly errcode?: number,
  ) {
    super(message)
    this.name = 'IlinkError'
  }
}

/**
 * Classify a thrown value: `IlinkError` passes through, timeouts and network faults are retryable, anything else
 * invalid.
 *
 * @param error - the thrown value.
 * @returns the iLink error kind.
 */
export function classifyIlink(error: unknown): IlinkErrorKind {
  if (error instanceof IlinkError) return error.kind
  if (error instanceof Error && error.name === 'TimeoutError') return 'retryable'
  const message = error instanceof Error ? error.message : String(error)
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(message)) return 'retryable'
  return 'invalid'
}
