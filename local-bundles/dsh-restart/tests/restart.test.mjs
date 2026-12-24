import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  RESUME_TEXT,
  createRestartPlugin,
  launchPlanPath,
  pendingMarkerPath,
  readPendingMarker,
  recoverPending,
  writeLaunchPlan,
  writePendingMarker,
} from '../index.js'

const testDir = dirname(fileURLToPath(import.meta.url))
const temporaryDirectories = []

function makeTemporaryDirectory() {
  const path = mkdtempSync(join(tmpdir(), 'dsh-restart-test-'))
  temporaryDirectories.push(path)
  return path
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const path = temporaryDirectories.pop()
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitForFile(path, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return
    await sleep(100)
  }
  throw new Error(`Timed out waiting for "${path}"`)
}

function createFakeContext({ profileDir, sessionId = 'session-1', origin, status = 'idle', flush = true } = {}) {
  const state = {
    tools: [],
    warnings: [],
    infos: [],
    ready: undefined,
    cancelled: false,
    disposers: [],
    exitCodes: [],
    followups: [],
    flushCount: 0,
    withoutInitiatorCount: 0,
  }
  const session = { id: sessionId, header: origin === undefined ? {} : { origin } }
  const agent = {
    session,
    status,
    followup(message) {
      state.followups.push(message)
      agent.status = 'running'
    },
  }
  const services = {
    profileContext: { dir: profileDir },
    appReady: {
      onReady(listener) {
        state.ready = listener
        return () => {
          state.cancelled = true
        }
      },
    },
    appExit(code) {
      state.exitCodes.push(code)
    },
    tools: {
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
    },
    sessions: {
      async flush(flushedSession) {
        assert.equal(flushedSession, session)
        state.flushCount += 1
        return flush
      },
    },
    sessionController: {
      async resolveAgent(id) {
        if (id === sessionId) return { agent }
        return { error: Object.assign(new Error('session not found'), { code: 'session/not-found' }) }
      },
    },
    agents: {
      async withoutInitiator(work) {
        state.withoutInitiatorCount += 1
        return work()
      },
    },
  }
  const ctx = {
    ...services,
    get(name) {
      return services[name]
    },
    effect(install) {
      const dispose = install()
      if (typeof dispose === 'function') state.disposers.push(dispose)
    },
    logger: {
      warn(...args) {
        state.warnings.push(args)
      },
      info(...args) {
        state.infos.push(args)
      },
    },
  }
  return { ctx, state, agent, session, services }
}

test('pending marker is atomic, validated, and removable by deletion', () => {
  const directory = makeTemporaryDirectory()
  const markerPath = pendingMarkerPath(directory)
  assert.equal(readPendingMarker(markerPath), undefined)
  const marker = writePendingMarker(markerPath, 'session-abc')
  assert.equal(marker.version, 1)
  assert.equal(marker.sessionId, 'session-abc')
  assert.equal(typeof marker.createdAt, 'string')
  assert.deepEqual(readPendingMarker(markerPath), marker)
  rmSync(markerPath)
  assert.equal(readPendingMarker(markerPath), undefined)

  writeFileSync(markerPath, '{ broken', 'utf8')
  assert.throws(() => readPendingMarker(markerPath), /not valid JSON/)
  writeFileSync(markerPath, JSON.stringify({ version: 2, sessionId: 'x' }), 'utf8')
  assert.throws(() => readPendingMarker(markerPath), /unsupported format/)
})

test('recovery queues one user continuation, flushes it, and removes the marker', async () => {
  const directory = makeTemporaryDirectory()
  const markerPath = pendingMarkerPath(directory)
  writePendingMarker(markerPath, 'session-1')
  const fake = createFakeContext({ profileDir: directory })

  const outcome = await recoverPending(fake.ctx, markerPath)

  assert.equal(outcome, 'delivered')
  assert.equal(fake.state.withoutInitiatorCount, 1)
  assert.equal(fake.state.followups.length, 1)
  const [message] = fake.state.followups
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'session-auto-resume')
  assert.equal(message.content[0].type, 'text')
  assert.equal(message.content[0].text, RESUME_TEXT)
  assert.match(message.content[0].text, /DSH 已重启完成/)
  assert.equal(typeof message.id, 'string')
  assert.equal(fake.state.flushCount, 1)
  assert.equal(existsSync(markerPath), false)
  assert.equal(fake.state.infos.length, 1)
})

test('recovery keeps the marker when persistence does not acknowledge the message', async () => {
  const directory = makeTemporaryDirectory()
  const markerPath = pendingMarkerPath(directory)
  writePendingMarker(markerPath, 'session-1')
  const fake = createFakeContext({ profileDir: directory, flush: false })

  assert.equal(await recoverPending(fake.ctx, markerPath), 'failed')
  assert.equal(fake.state.followups.length, 1)
  assert.equal(readPendingMarker(markerPath)?.sessionId, 'session-1')
  assert.equal(fake.state.warnings.length, 1)
})

test('recovery skips an already running session and retires a missing session marker', async () => {
  const directory = makeTemporaryDirectory()
  const markerPath = pendingMarkerPath(directory)
  writePendingMarker(markerPath, 'session-1')
  const running = createFakeContext({ profileDir: directory, status: 'running' })
  assert.equal(await recoverPending(running.ctx, markerPath), 'already-running')
  assert.equal(running.state.followups.length, 0)
  assert.equal(existsSync(markerPath), false)

  writePendingMarker(markerPath, 'gone-session')
  const missing = createFakeContext({ profileDir: directory })
  assert.equal(await recoverPending(missing.ctx, markerPath), 'missing-session')
  assert.equal(missing.state.followups.length, 0)
  assert.equal(existsSync(markerPath), false)
  assert.equal(missing.state.warnings.length, 1)
})

test('plugin registers restart_dsh, schedules one exit, and records the current session', async () => {
  const directory = makeTemporaryDirectory()
  const fake = createFakeContext({ profileDir: directory, sessionId: 'session-top' })
  const calls = { helpers: [], exitCallbacks: [] }
  createRestartPlugin(fake.ctx, {
    async spawnHelper(markerPath, oldPid) {
      calls.helpers.push({ markerPath, oldPid })
    },
    scheduleExit(callback, delay) {
      calls.exitCallbacks.push(callback)
      calls.delay = delay
    },
    makeLaunchPlan() {
      return { version: 1, command: 'test-node', args: ['test-entry.js'], cwd: directory }
    },
  })

  assert.equal(fake.state.tools.length, 1)
  const tool = fake.state.tools[0]
  assert.equal(tool.name, 'restart_dsh')
  assert.deepEqual(tool.parameters, { type: 'object', properties: {}, additionalProperties: false })
  assert.deepEqual(tool.output.render({}, 'done'), [{ type: 'text', text: 'done' }])

  const result = await tool.execute({}, { agent: fake.agent })
  assert.match(result, /已安排重启 DSH/)
  assert.equal(calls.helpers.length, 1)
  assert.equal(calls.helpers[0].oldPid, process.pid)
  assert.equal(readPendingMarker(pendingMarkerPath(directory)).sessionId, 'session-top')
  assert.deepEqual(JSON.parse(readFileSync(launchPlanPath(pendingMarkerPath(directory)), 'utf8')), {
    version: 1,
    command: 'test-node',
    args: ['test-entry.js'],
    cwd: directory,
  })
  assert.equal(calls.exitCallbacks.length, 1)
  assert.deepEqual(fake.state.exitCodes, [])
  calls.exitCallbacks[0]()
  assert.deepEqual(fake.state.exitCodes, [0])

  await assert.rejects(tool.execute({}, { agent: fake.agent }), /already scheduled/)
  assert.equal(calls.helpers.length, 1)
})

test('scheduling failure rolls back the marker and allows another call', async () => {
  const directory = makeTemporaryDirectory()
  const markerPath = pendingMarkerPath(directory)
  const fake = createFakeContext({ profileDir: directory })
  let shouldFail = true
  createRestartPlugin(fake.ctx, {
    async spawnHelper() {
      if (shouldFail) throw new Error('helper unavailable')
    },
    scheduleExit() {},
    makeLaunchPlan() {
      return { version: 1, command: 'test-node', args: [], cwd: directory }
    },
  })
  const tool = fake.state.tools[0]

  await assert.rejects(tool.execute({}, { agent: fake.agent }), /helper unavailable/)
  assert.equal(existsSync(markerPath), false)
  assert.equal(existsSync(launchPlanPath(markerPath)), false)
  shouldFail = false
  await tool.execute({}, { agent: fake.agent })
  assert.equal(readPendingMarker(markerPath).sessionId, 'session-1')
})

test('a subagent session cannot schedule a restart', async () => {
  const directory = makeTemporaryDirectory()
  const fake = createFakeContext({ profileDir: directory, origin: 'subagent' })
  let spawned = false
  createRestartPlugin(fake.ctx, {
    async spawnHelper() {
      spawned = true
    },
    scheduleExit() {},
  })
  await assert.rejects(fake.state.tools[0].execute({}, { agent: fake.agent }), /top-level session/)
  assert.equal(spawned, false)
  assert.equal(existsSync(pendingMarkerPath(directory)), false)
})

test('appReady triggers pending recovery and disposal awaits it', async () => {
  const directory = makeTemporaryDirectory()
  const markerPath = pendingMarkerPath(directory)
  writePendingMarker(markerPath, 'session-1')
  const fake = createFakeContext({ profileDir: directory })
  createRestartPlugin(fake.ctx, { spawnHelper: async () => {} })

  assert.equal(typeof fake.state.ready, 'function')
  fake.state.ready()
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline && (existsSync(markerPath) || fake.state.infos.length === 0)) await sleep(10)
  assert.equal(existsSync(markerPath), false)
  assert.equal(fake.state.followups.length, 1)
  for (const dispose of fake.state.disposers) await dispose()
  assert.equal(fake.state.cancelled, true)
})

test('detached helper waits for its old DSH process and respawns with clean environment', { timeout: 15_000 }, async () => {
  const directory = makeTemporaryDirectory()
  const markerPath = pendingMarkerPath(directory)
  writePendingMarker(markerPath, 'session-helper-test')
  const resultPath = join(directory, 'respawned.json')
  const childEntry = join(directory, 'child.mjs')
  writeFileSync(
    childEntry,
    [
      "import { writeFileSync } from 'node:fs'",
      'writeFileSync(process.argv[2], JSON.stringify({',
      '  pid: process.pid,',
      '  cwd: process.cwd(),',
      '  staleSession: process.env.DSH_SESSION_ID ?? null,',
      '  probe: process.env.DSH_RESTART_TEST_VALUE ?? null,',
      '}))',
      '',
    ].join('\n'),
    'utf8',
  )
  writeLaunchPlan(markerPath, {
    version: 1,
    command: process.execPath,
    args: [childEntry, resultPath],
    cwd: directory,
  })
  const parentSource = join(directory, 'parent.mjs')
  const indexUrl = pathToFileURL(join(testDir, '..', 'index.js')).href
  writeFileSync(
    parentSource,
    [
      `import { startDetachedHelper } from ${JSON.stringify(indexUrl)}`,
      'startDetachedHelper(process.env.DSH_RESTART_MARKER, process.pid)',
      '  .then(() => setTimeout(() => process.exit(0), 150))',
      '  .catch((error) => { console.error(error); process.exit(2) })',
      '',
    ].join('\n'),
    'utf8',
  )
  const parent = spawn(process.execPath, [parentSource], {
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
    env: {
      ...process.env,
      DSH_RESTART_MARKER: markerPath,
      DSH_SESSION_ID: 'stale-session-id',
      DSH_RESTART_TEST_VALUE: 'kept',
    },
  })
  const exit = await new Promise((resolve, reject) => {
    parent.once('error', reject)
    parent.once('exit', (code, signal) => resolve({ code, signal }))
  })
  assert.equal(exit.code, 0)

  await waitForFile(resultPath)
  const respawned = JSON.parse(readFileSync(resultPath, 'utf8'))
  assert.ok(respawned.pid > 0)
  assert.notEqual(respawned.pid, parent.pid)
  assert.equal(respawned.staleSession, null)
  assert.equal(respawned.probe, 'kept')
  assert.equal(respawned.cwd.toLowerCase(), directory.toLowerCase())

  const logPath = join(directory, '.dsh-restart-launcher.log')
  assert.match(readFileSync(logPath, 'utf8'), /restarted DSH/)
  assert.equal(existsSync(launchPlanPath(markerPath)), false)
  // The new host is a separate process; leave time for it to exit before cleanup.
  await sleep(300)
})
