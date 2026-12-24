/**
 * Restart the DSH host on request and resume the session that requested it.
 *
 * A tool call writes one pending session marker, starts a detached helper and
 * requests a normal launcher exit. The helper waits for this process to exit
 * and starts the same CLI invocation again. After the new host reports ready,
 * this plugin reads the marker, queues one continuation message in the saved
 * session and removes the marker once the message is flushed.
 *
 * @module @local/dsh-restart
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIRECTORY = dirname(fileURLToPath(import.meta.url))
const LAUNCHER_PATH = join(PLUGIN_DIRECTORY, 'relaunch.js')
const PENDING_MARKER_NAME = '.dsh-restart-pending.json'
const LAUNCH_PLAN_SUFFIX = '.launch.json'
const LAUNCHER_LOG_NAME = '.dsh-restart-launcher.log'
const RESTART_EXIT_DELAY_MS = 500

/** Services this host-only plugin reads from the DSH profile. */
export const inject = [
  'tools',
  'sessions',
  'sessionController',
  'agents',
  'profileContext',
  'appReady',
  'appExit',
]

/** Message sent to the saved session after DSH starts again. */
export const RESUME_TEXT =
  'DSH 已重启完成。这是插件自动发送的续跑消息，不是用户的新请求。'
  + '请先回顾当前会话和计划，确认之前进行到哪一步；对被中断的工具调用检查结果，'
  + '避免重复已经执行成功的操作，然后从断点继续完成用户的任务。'
  + '如果之前的任务已经完成，请直接汇报完成情况，不要重新执行已完成的工作。'

/**
 * Compute the pending-marker path for a DSH profile directory.
 * @param {string} profileDir - Current profile directory.
 * @returns {string} Absolute marker path.
 */
export function pendingMarkerPath(profileDir) {
  return join(profileDir, PENDING_MARKER_NAME)
}

/**
 * Compute the launch-plan path associated with a pending marker.
 * @param {string} markerPath - Pending-marker path.
 * @returns {string} Absolute launch-plan path.
 */
export function launchPlanPath(markerPath) {
  return `${markerPath}${LAUNCH_PLAN_SUFFIX}`
}

/**
 * Capture the exact current Node/DSH invocation so the helper can repeat it.
 * Inherited environment variables stay in memory and are never written to disk.
 * @returns {{version: 1, command: string, args: string[], cwd: string}} Launch plan.
 */
export function currentLaunchPlan() {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error('Cannot determine the DSH entry script from process.argv')
  }
  return {
    version: 1,
    command: process.execPath,
    args: [...process.execArgv, entry, ...process.argv.slice(2)],
    cwd: process.cwd(),
  }
}

function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    renameSync(temporaryPath, path)
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true })
    } catch (cleanupError) {
      void cleanupError
    }
    throw error
  }
}

/**
 * Atomically write the pending session marker.
 * @param {string} markerPath - Pending-marker path.
 * @param {string} sessionId - Session to resume after the restart.
 * @returns {{version: 1, sessionId: string, createdAt: string}} Written marker.
 */
export function writePendingMarker(markerPath, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new TypeError('A non-empty session id is required')
  }
  const marker = { version: 1, sessionId, createdAt: new Date().toISOString() }
  atomicWriteJson(markerPath, marker)
  return marker
}

/**
 * Read and validate a pending session marker.
 * @param {string} markerPath - Pending-marker path.
 * @returns {{version: 1, sessionId: string, createdAt: string} | undefined} Marker, or undefined when absent.
 */
export function readPendingMarker(markerPath) {
  let text
  try {
    text = readFileSync(markerPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  let marker
  try {
    marker = JSON.parse(text)
  } catch (error) {
    throw new Error(`The DSH restart marker "${markerPath}" is not valid JSON`, { cause: error })
  }
  if (
    marker === null
    || typeof marker !== 'object'
    || marker.version !== 1
    || typeof marker.sessionId !== 'string'
    || marker.sessionId.trim().length === 0
  ) {
    throw new Error(`The DSH restart marker "${markerPath}" has an unsupported format`)
  }
  return marker
}

/**
 * Atomically write the launch plan the detached helper executes.
 * @param {string} markerPath - Pending-marker path.
 * @param {{version: 1, command: string, args: string[], cwd: string}} plan - Launch plan.
 */
export function writeLaunchPlan(markerPath, plan) {
  atomicWriteJson(launchPlanPath(markerPath), plan)
}

/**
 * Start the detached relauncher. It waits for `oldPid` before starting DSH.
 * @param {string} markerPath - Pending-marker path.
 * @param {number} oldPid - PID of the DSH process that must exit first.
 * @returns {Promise<void>} Resolves once the helper process has spawned.
 */
export function startDetachedHelper(markerPath, oldPid) {
  return new Promise((resolve, reject) => {
    let logFd
    try {
      logFd = openSync(join(dirname(markerPath), LAUNCHER_LOG_NAME), 'a')
    } catch (error) {
      reject(error)
      return
    }
    const helper = spawn(
      process.execPath,
      [LAUNCHER_PATH, markerPath, String(oldPid)],
      {
        cwd: PLUGIN_DIRECTORY,
        detached: true,
        stdio: ['ignore', logFd, logFd, 'ipc'],
        windowsHide: true,
      },
    )
    const closeLog = () => {
      if (logFd === undefined) return
      const descriptor = logFd
      logFd = undefined
      closeSync(descriptor)
    }
    helper.once('error', (error) => {
      closeLog()
      reject(error)
    })
    helper.once('spawn', () => {
      closeLog()
      // Keep the IPC channel available to the helper as an exit signal without
      // letting it keep the old host's event loop alive.
      helper.channel?.unref()
      helper.unref()
      resolve()
    })
  })
}

/**
 * Queue one continuation message in the marked session.
 *
 * A missing session retires the marker. Persistence failures keep it for a
 * later process start to retry. The marker is removed only after a successful
 * session flush acknowledges the queued message.
 * @param {object} ctx - Host plugin context.
 * @param {string} markerPath - Pending-marker path.
 * @returns {Promise<string>} Outcome for diagnostics and tests.
 */
export async function recoverPending(ctx, markerPath) {
  let marker
  try {
    marker = readPendingMarker(markerPath)
  } catch (error) {
    ctx.logger.warn('dsh-restart: the pending restart marker could not be read', error)
    return 'unreadable'
  }
  if (marker === undefined) return 'none'

  const { sessionId } = marker
  let outcome
  try {
    outcome = await ctx.agents.withoutInitiator(async () => {
      const resolved = await ctx.sessionController.resolveAgent(sessionId)
      if ('error' in resolved) {
        if (resolved.error?.code === 'session/not-found') {
          rmSync(markerPath, { force: true })
          ctx.logger.warn(`dsh-restart: session "${sessionId}" no longer exists; discarded its restart marker`)
          return 'missing-session'
        }
        ctx.logger.warn(`dsh-restart: could not resolve session "${sessionId}"; keeping the restart marker`, resolved.error)
        return 'failed'
      }

      const { agent } = resolved
      if (agent.status === 'running') {
        rmSync(markerPath, { force: true })
        return 'already-running'
      }

      agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: RESUME_TEXT }],
        source: { kind: 'session-auto-resume' },
      })

      let saved = false
      try {
        saved = await ctx.sessions.flush(agent.session)
      } catch (error) {
        ctx.logger.warn(`dsh-restart: could not flush the continuation for session "${sessionId}"; keeping the marker`, error)
        return 'failed'
      }
      if (!saved) {
        ctx.logger.warn(`dsh-restart: session persistence did not acknowledge the continuation for "${sessionId}"; keeping the marker`)
        return 'failed'
      }

      try {
        rmSync(markerPath, { force: true })
      } catch (error) {
        ctx.logger.warn(
          `dsh-restart: resumed session "${sessionId}", but could not remove its marker; a later start could resume it again`,
          error,
        )
        return 'delivered'
      }
      return 'delivered'
    })
  } catch (error) {
    ctx.logger.warn(`dsh-restart: could not resume session "${sessionId}" after restart; keeping the marker`, error)
    return 'failed'
  }

  if (outcome === 'delivered') {
    ctx.logger.info(`dsh-restart: resumed session "${sessionId}" after DSH restarted`)
  }
  return outcome
}

/**
 * Install the tool and startup recovery. Extra hooks exist only for isolated
 * tests; production calls this without the second argument.
 * @param {object} ctx - Host plugin context.
 * @param {object} [hooks] - Test overrides for side-effecting operations.
 * @returns {void}
 */
export function createRestartPlugin(ctx, hooks = {}) {
  const profile = ctx.get('profileContext')
  const ready = ctx.get('appReady')
  const exit = ctx.get('appExit')
  if (
    profile === undefined
    || typeof profile?.dir !== 'string'
    || ready === undefined
    || typeof ready.onReady !== 'function'
    || typeof exit !== 'function'
  ) {
    throw new Error('dsh-restart requires a DSH CLI host with appReady, appExit and profileContext')
  }

  const markerPath = pendingMarkerPath(profile.dir)
  const spawnHelper = hooks.spawnHelper ?? startDetachedHelper
  const scheduleExit = hooks.scheduleExit ?? ((callback, delay) => setTimeout(callback, delay))
  const makeLaunchPlan = hooks.makeLaunchPlan ?? currentLaunchPlan

  let disposed = false
  let recovery = Promise.resolve()
  let scheduled = false

  ctx.effect(() => {
    const cancelReady = ready.onReady(() => {
      if (disposed) return
      recovery = recoverPending(ctx, markerPath)
    })
    return async () => {
      disposed = true
      if (typeof cancelReady === 'function') cancelReady()
      await recovery
    }
  })

  ctx.tools.register({
    name: 'restart_dsh',
    description:
      '重启当前 DSH 进程，并在重启后自动向当前会话发送一条续跑消息。'
      + '用户要求重启 DSH，或重新加载插件、配置需要重启进程时使用。无需参数，只能从普通顶层会话调用。'
      + '调用成功后旧进程会退出，新进程启动后会继续本会话；不要在同一轮再次调用。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value) }]
      },
    },
    async execute(_args, exec) {
      if (scheduled) {
        throw new Error('DSH restart is already scheduled for this process; do not call restart_dsh again')
      }
      const session = exec?.agent?.session
      if (session === undefined || typeof session.id !== 'string') {
        throw new Error('restart_dsh must be called from an active DSH session')
      }
      if (session.header?.origin === 'subagent') {
        throw new Error('restart_dsh can only be called from an ordinary top-level session, not a subagent session')
      }

      scheduled = true
      try {
        writePendingMarker(markerPath, session.id)
        writeLaunchPlan(markerPath, makeLaunchPlan())
        await spawnHelper(markerPath, process.pid)
      } catch (error) {
        scheduled = false
        rmSync(markerPath, { force: true })
        rmSync(launchPlanPath(markerPath), { force: true })
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`Could not schedule the DSH restart: ${detail}`, { cause: error })
      }

      scheduleExit(() => {
        try {
          exit(0)
        } catch (error) {
          ctx.logger.warn('dsh-restart: appExit failed after scheduling the restart', error)
          process.exitCode = 1
          process.exit(1)
        }
      }, RESTART_EXIT_DELAY_MS)

      return `已安排重启 DSH，当前会话 "${session.id}" 会自动续跑。工具结果返回后旧进程将退出；新进程启动后会发送续跑消息，不要在本轮再次调用 restart_dsh。`
    },
  })
}

/**
 * DSH function-plugin entry point.
 * @param {object} ctx - Host plugin context.
 * @returns {void}
 */
export function apply(ctx) {
  createRestartPlugin(ctx)
}
