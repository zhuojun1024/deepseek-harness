/**
 * Detached helper for the DSH restart plugin.
 *
 * Usage: node relaunch.js <pending-marker-path> <old-host-pid>
 * The helper waits for the old DSH process to exit, then starts the exact CLI
 * invocation stored in the adjacent launch plan. When the plugin spawns this
 * helper with an IPC channel, the channel's disconnect event reports that the
 * old host is gone. Without IPC, it polls the process id instead.
 * Environment variables stay in memory; the stale DSH_SESSION_ID is removed
 * before starting the new host.
 */

import { spawn } from 'node:child_process'
import { closeSync, appendFileSync, openSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

const POLL_MS = 100
const SETTLE_MS = 250
const LAUNCHER_LOG_NAME = '.dsh-restart-launcher.log'

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** @param {number} pid @returns {boolean} Whether the process still exists. */
export function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    // EPERM means it exists but belongs to another user; reporting alive is safer.
    return true
  }
}

/**
 * Wait for a process to exit and leave a short grace period for handles to settle.
 * @param {number} pid - Process to observe.
 * @returns {Promise<void>} Resolves after the process is gone.
 */
export async function waitForProcessExit(pid) {
  if (process.connected) {
    await new Promise((resolve) => {
      process.once('disconnect', resolve)
    })
    await sleep(SETTLE_MS)
    return
  }
  while (processExists(pid)) await sleep(POLL_MS)
  await sleep(SETTLE_MS)
}

function readLaunchPlan(path) {
  const plan = JSON.parse(readFileSync(path, 'utf8'))
  if (
    plan === null
    || typeof plan !== 'object'
    || plan.version !== 1
    || typeof plan.command !== 'string'
    || plan.command.length === 0
    || !Array.isArray(plan.args)
    || !plan.args.every(argument => typeof argument === 'string')
    || typeof plan.cwd !== 'string'
    || plan.cwd.length === 0
  ) {
    throw new Error(`Invalid DSH restart launch plan at "${path}"`)
  }
  return plan
}

function environmentWithoutStaleSession(environment) {
  const next = { ...environment }
  delete next.DSH_SESSION_ID
  return next
}

function appendLog(logPath, message) {
  appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`, 'utf8')
}

async function main() {
  const markerPath = process.argv[2]
  const oldPid = Number(process.argv[3])
  if (
    typeof markerPath !== 'string'
    || markerPath.length === 0
    || !Number.isSafeInteger(oldPid)
    || oldPid <= 0
  ) {
    throw new Error('Usage: relaunch.js <pending-marker-path> <old-host-pid>')
  }

  const planPath = `${markerPath}.launch.json`
  const logPath = join(dirname(markerPath), LAUNCHER_LOG_NAME)
  appendLog(logPath, `relauncher started; waiting for old PID ${oldPid}`)
  await waitForProcessExit(oldPid)
  appendLog(logPath, `old PID ${oldPid} exited; reading the launch plan`)

  const plan = readLaunchPlan(planPath)
  const logFd = openSync(logPath, 'a')
  let child
  try {
    child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: environmentWithoutStaleSession(process.env),
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
  } finally {
    closeSync(logFd)
  }
  child.unref()

  try {
    rmSync(planPath, { force: true })
  } catch (error) {
    appendLog(logPath, `restarted DSH but could not remove launch plan: ${error instanceof Error ? error.message : String(error)}`)
  }
  appendLog(logPath, `restarted DSH from PID ${process.pid} after old PID ${oldPid} exited; new PID ${child.pid}`)
}

main().catch((error) => {
  try {
    const markerPath = process.argv[2]
    if (typeof markerPath === 'string' && markerPath.length > 0) {
      const logPath = join(dirname(markerPath), LAUNCHER_LOG_NAME)
      appendLog(logPath, `restart failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    }
  } catch (logError) {
    void logError
  }
  process.exitCode = 1
})
