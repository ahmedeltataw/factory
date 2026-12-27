import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fstatSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { waitForLockSync } from 'fs-native-extensions'

const lockContext = new AsyncLocalStorage()
const activeRuns = new Map()

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'EPERM') return true
    if (error.code === 'ESRCH') return false
    throw error
  }
}

// Serialize only the read/compare/unlink operation. A second stale-lock
// collector can have the old file open after a new owner has taken its place.
function inspect(lockPath, releaseToken) {
  let fd
  try {
    fd = openSync(lockPath, 'r+')
    waitForLockSync(fd)
    const opened = fstatSync(fd, { bigint: true })
    const current = statSync(lockPath, { bigint: true })
    if (opened.ino !== current.ino || opened.dev !== current.dev) return

    let owner
    try {
      owner = JSON.parse(readFileSync(fd, 'utf8'))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    if (releaseToken) {
      if (owner?.token === releaseToken) unlinkSync(lockPath)
      return
    }
    if (Number.isInteger(owner?.pid)) {
      if (isPidAlive(owner.pid)) return owner
    } else if (Date.now() - Number(opened.mtimeMs) <= 2000) {
      return { label: 'initializing' }
    }
    unlinkSync(lockPath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function handle(lockPath, token, reentrant) {
  return {
    lockPath, token, reentrant,
    env: { ...process.env, FACTORY_HEAVY_LOCK_PATH: lockPath, FACTORY_HEAVY_LOCK_TOKEN: token },
    release() {
      if (!reentrant) inspect(lockPath, token)
    },
  }
}

export async function acquireHeavyLock({
  label = 'suite',
  lockPath = process.env.FACTORY_HEAVY_LOCK_PATH || path.join(homedir(), '.factory-heavy-run.lock'),
  timeoutMs = Infinity,
  pollMs = 250,
  noWait = false,
} = {}) {
  if (typeof lockPath !== 'string' || !lockPath.trim()) throw new Error('Expected a non-empty lock path')
  if (typeof label !== 'string' || !label.trim()) throw new Error('Expected a non-empty label')
  if ((timeoutMs !== Infinity && !Number.isSafeInteger(timeoutMs)) || timeoutMs < 0 ||
      !Number.isSafeInteger(pollMs) || pollMs < 1) throw new Error('Invalid lock timeout or poll interval')
  lockPath = path.resolve(lockPath)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let fd
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const owner = inspect(lockPath)
      if (!owner && Date.now() > deadline) throw new Error('Heavy lock acquisition timed out')
      if (!owner) continue
      const inheritedToken = lockContext.getStore() ?? process.env.FACTORY_HEAVY_LOCK_TOKEN
      if (owner.token && owner.token === inheritedToken) {
        return handle(lockPath, owner.token, true)
      }
      const remaining = deadline - Date.now()
      if (noWait || remaining <= 0) throw new Error(`Heavy lock held by ${owner.label ?? 'another run'}`)
      await sleep(Math.min(pollMs, remaining))
      continue
    }

    const token = randomUUID()
    const startedAtMs = Date.now()
    try {
      waitForLockSync(fd)
      writeFileSync(fd, JSON.stringify({
        token, pid: process.pid, label, startedAt: new Date(startedAtMs).toISOString(), startedAtMs,
      }))
    } finally {
      closeSync(fd)
    }
    return handle(lockPath, token, false)
  }
}

function runCommand(command, args, { env, signal, children, cwd }) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', env, signal })
    children.add(child)
    child.on('error', error => {
      // Aborting signals this child's open process handle. Wait for close
      // before releasing ownership or removing its temporary directory.
      if (error.name === 'AbortError') return
      children.delete(child)
      reject(error)
    })
    child.once('close', code => {
      children.delete(child)
      resolve(code ?? 1)
    })
  })
}

export async function withHeavyLock(options, run) {
  const lock = await acquireHeavyLock(options)
  // Nested work shares the owner's cancellation and child handles. Only the
  // outer invocation should release the lock and exit on interruption.
  const active = activeRuns.get(lock.token)
  if (lock.reentrant && active) {
    return lockContext.run(lock.token, () => run({ ...lock, ...active }))
  }

  const controller = new AbortController()
  const { signal } = controller
  const children = new Set()
  const execution = {
    signal,
    runCommand: (command, args, { cwd } = {}) =>
      runCommand(command, args, { env: lock.env, signal, children, cwd }),
  }
  let exitCode
  let deadline
  function interrupt(name) {
    if (signal.aborted) return
    controller.abort()
    if (lock.reentrant) return
    exitCode = name === 'SIGINT' ? 130 : 143
    // Bound shutdown if the caller ignores cancellation.
    deadline = setTimeout(() => {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      lock.release()
      process.exit(exitCode)
    }, 5000)
  }
  activeRuns.set(lock.token, execution)
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    return await lockContext.run(lock.token, () => run({ ...lock, ...execution }))
  } finally {
    activeRuns.delete(lock.token)
    clearTimeout(deadline)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    lock.release()
    if (exitCode) process.exit(exitCode)
  }
}

function parseMilliseconds(raw) {
  if (raw === undefined) return
  const ms = /^\d+$/.test(raw.trim()) ? Number(raw) : NaN
  if (!Number.isSafeInteger(ms)) throw new Error('Invalid lock timeout or poll interval')
  return ms
}

async function main(args) {
  const separator = args.indexOf('--')
  if (separator < 0 || !args[separator + 1]) throw new Error('Expected -- <command> [args...]')
  const { values } = parseArgs({
    args: args.slice(0, separator),
    options: {
      label: { type: 'string' },
      'lock-path': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'poll-ms': { type: 'string' },
      'no-wait': { type: 'boolean' },
    },
  })
  let [command, ...childArgs] = args.slice(separator + 1)
  // Avoid invoking a .cmd shim through a shell on Windows. pnpm may
  // preserve the optional separator in "pnpm test -- <filters>".
  if (command === 'vitest' && childArgs[0] === 'run') {
    command = process.execPath
    if (childArgs[1] === '--') childArgs.splice(1, 1)
    const vitest = './node_modules/vitest/vitest.mjs'
    childArgs.unshift(existsSync(vitest) ? vitest : path.resolve(import.meta.dirname, '..', vitest))
  }
  return withHeavyLock({
    label: values.label,
    lockPath: values['lock-path'],
    timeoutMs: parseMilliseconds(values['timeout-ms']),
    pollMs: parseMilliseconds(values['poll-ms']),
    noWait: values['no-wait'],
  }, lock => lock.runCommand(command, childArgs))
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
