/**
 * Shared wire-side types of the adapter: the passive-reply referrer every publication carries.
 *
 * @module @deepseek-ai/cordis-plugin-im-adapter-clawbot/types
 */

/** Passive-reply context of a ClawBot chat: the inbound `context_token` and the peer user id. */
export interface ClawbotReferrer {
  /** Current inbound `context_token`; empty when unknown (active send without context). */
  contextToken: string
  /** Peer user id (`to_user_id` of the reply). */
  chat: string
}
