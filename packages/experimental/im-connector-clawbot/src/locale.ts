/**
 * Strings of the session command layer, zh and en.
 *
 * @module @deepseek-ai/dsh-im-connector-clawbot/locale
 */

/** Strings of one locale. */
export interface ClawbotStrings {
  created: string
  removed: string
  switched: string
  activeMark: string
  invalidIndex: string
  noSession: string
  listTitle: string
  chatTitle: string
  chatTitleFallback: string
}

const ZH: ClawbotStrings = {
  created: '已新建会话并切换。',
  removed: '已重置该会话。',
  switched: '已切换到该会话，后续消息将进入它。',
  activeMark: '（当前）',
  invalidIndex: '编号无效。',
  noSession: '该聊天还没有会话。',
  listTitle: '会话列表：',
  chatTitle: '微信',
  chatTitleFallback: '微信会话',
}

const EN: ClawbotStrings = {
  created: 'Created a new session and switched to it.',
  removed: 'Reset that session.',
  switched: 'Switched to that session; later messages go to it.',
  activeMark: ' (active)',
  invalidIndex: 'Invalid number.',
  noSession: 'This chat has no session yet.',
  listTitle: 'Sessions:',
  chatTitle: 'WeChat',
  chatTitleFallback: 'WeChat session',
}

/**
 * Strings of one locale.
 *
 * @param locale - `zh` or `en`.
 * @returns the string table.
 */
export function stringsOf(locale: 'zh' | 'en'): ClawbotStrings {
  return locale === 'en' ? EN : ZH
}
