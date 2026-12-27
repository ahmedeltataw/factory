import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { repoRoot, scriptsDir } from './scripts/helpers.ts'

let cwd: string
let lock: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), `retro-${randomUUID()}-`))
  lock = path.join(cwd, 'heavy.lock')
  env = { ...process.env, FACTORY_HEAVY_LOCK_PATH: lock }
  delete env.FACTORY_HEAVY_LOCK_TOKEN
  // A staged run inherits the invoking hook's Git environment.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key]
})

afterEach(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }))

function write(name: string, text: string) {
  const file = path.join(cwd, name)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}

function git(...args: string[]) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
}

function run(script: string, ...args: string[]) {
  return runFrom(cwd, script, ...args)
}

function runFrom(dir: string, script: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [path.join(scriptsDir, script), ...args], {
    cwd: dir, env, encoding: 'utf8', timeout: 5000,
  })
  if (result.error) throw result.error
  return result
}

describe('host heavy lock', () => {
  const moduleUrl = pathToFileURL(path.join(scriptsDir, 'host-lock.mjs')).href
  const child = ['--', process.execPath, '-e', 'console.log("ran")']

  it('rejects blank lock options before running a command', async () => {
    const { acquireHeavyLock } = await import(moduleUrl)
    for (const flag of ['--timeout-ms', '--poll-ms', '--lock-path', '--label']) {
      const result = run('host-lock.mjs', flag, '', ...child)
      expect(result.status, flag).toBe(1)
      expect(result.stdout).toBe('')
    }
    await expect(acquireHeavyLock({ lockPath: '  ' })).rejects.toThrow(/path/i)
    await expect(acquireHeavyLock({ lockPath: lock, label: '  ' })).rejects.toThrow(/label/i)
    expect(existsSync(lock)).toBe(false)
  })

  it('forwards Vitest filters without the optional pnpm separator', () => {
    write('node_modules/vitest/vitest.mjs', 'console.log(JSON.stringify(process.argv.slice(2)))')
    const result = run('host-lock.mjs', '--', 'vitest', 'run', '--', 'a.spec.ts')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('["run","a.spec.ts"]')
    expect(existsSync(lock)).toBe(false)
  })

  it('shares ownership only within the nested async call chain', async () => {
    const { acquireHeavyLock, withHeavyLock } = await import(moduleUrl)
    const options = { lockPath: lock, noWait: true }
    const entered = Promise.withResolvers<void>()
    const outer = withHeavyLock(options, async () => {
      const original = readFileSync(lock, 'utf8')
      entered.resolve()
      const nested = await withHeavyLock(options, async ({ reentrant }: { reentrant: boolean }) => reentrant)
      expect(nested).toBe(true)
      expect(readFileSync(lock, 'utf8')).toBe(original)
    })
    await entered.promise
    await expect(acquireHeavyLock(options)).rejects.toThrow('Heavy lock held')
    await outer
    expect(existsSync(lock)).toBe(false)
  })

  it('refuses an unrelated contender but lets an inherited token through without releasing', async () => {
    const { acquireHeavyLock } = await import(moduleUrl)
    const owner = await acquireHeavyLock({ lockPath: lock, label: 'suite' })
    try {
      const original = readFileSync(lock, 'utf8')
      expect(owner.reentrant).toBe(false)
      const blocked = run('host-lock.mjs', '--no-wait', ...child)
      expect(blocked.status).toBe(1)
      expect(blocked.stderr).toContain('suite')
      expect(blocked.stdout).toBe('')
      env.FACTORY_HEAVY_LOCK_TOKEN = owner.token
      const nested = run('host-lock.mjs', '--no-wait', ...child)
      expect(nested.status, nested.stderr).toBe(0)
      expect(nested.stdout.trim()).toBe('ran')
      expect(readFileSync(lock, 'utf8')).toBe(original)
      write('heavy.lock', JSON.stringify({ token: randomUUID(), pid: process.pid }))
    } finally {
      owner.release()
    }
    expect(existsSync(lock)).toBe(true)
  })

  it('treats EPERM as alive and ESRCH or invalid PIDs as dead', async () => {
    const { isPidAlive } = await import(moduleUrl)
    const kill = vi.spyOn(process, 'kill')
    try {
      expect(isPidAlive(-1)).toBe(false)
      expect(isPidAlive(0)).toBe(false)
      expect(kill).not.toHaveBeenCalled()
      for (const code of ['EPERM', 'ESRCH']) {
        kill.mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }) })
        expect(isPidAlive(process.pid)).toBe(code === 'EPERM')
        expect(kill).toHaveBeenLastCalledWith(process.pid, 0)
      }
    } finally {
      kill.mockRestore()
    }
  })

  it('aborts nested work and lets the outer owner clean up before exiting', () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { existsSync } from 'node:fs'
      import { withHeavyLock } from ${JSON.stringify(moduleUrl)}
      await withHeavyLock({}, async ({ lockPath, signal }) => {
        try {
          await withHeavyLock({ noWait: true }, async inner => {
            process.emit('SIGTERM', 'SIGTERM')
            if (inner.reentrant && inner.signal.aborted) console.log('inner aborted')
          })
        } finally {
          if (signal.aborted && existsSync(lockPath)) console.log('cleaned up under lock')
        }
      })
    `], { cwd, env, encoding: 'utf8', timeout: 5000 })
    expect(result.status, result.stderr).toBe(143)
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(['inner aborted', 'cleaned up under lock'])
    expect(existsSync(lock)).toBe(false)
  })

  it('reclaims an exited PID, forwards ownership to a nested CLI, then releases', () => {
    const exited = spawnSync(process.execPath, ['-e', ''], { cwd, env })
    expect(exited.status).toBe(0)
    write('heavy.lock', JSON.stringify({ pid: exited.pid, token: randomUUID() }))
    const result = run('host-lock.mjs', '--no-wait', '--', process.execPath,
      path.join(scriptsDir, 'host-lock.mjs'), '--no-wait', ...child)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('ran')
    expect(existsSync(lock)).toBe(false)
  })

  it('protects partial writes and recovers old corrupt locks', () => {
    write('heavy.lock', '{')
    expect(run('host-lock.mjs', '--no-wait', ...child).status).toBe(1)
    const old = new Date(Date.now() - 5000)
    utimesSync(lock, old, old)
    expect(run('host-lock.mjs', '--no-wait', ...child).status).toBe(0)
    expect(existsSync(lock)).toBe(false)
  })
})

describe('pre-commit checks', () => {
  it('rejects unknown flags before installing or running checks', () => {
    expect(run('install-hooks.mjs', '--unknown').status).toBe(1)
    const result = run('check.mjs', '--stage')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--stage')
    expect(result.stdout).toBe('')
  })

  it('installs an LF hook from a Git subdirectory and skips a source archive', () => {
    expect(run('install-hooks.mjs').status).toBe(0)
    git('init', '-q')
    const hook = '.githooks/pre-commit'
    const text = readFileSync(path.join(repoRoot, hook), 'utf8')
    expect(text).not.toContain('\r')
    expect(text).toContain('#!/usr/bin/env sh\n')
    expect(text).toContain('node scripts/check.mjs --staged')
    write(hook, text)
    const sub = path.join(cwd, 'sub')
    mkdirSync(sub)
    const result = runFrom(sub, 'install-hooks.mjs')
    expect(result.status, result.stderr).toBe(0)
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe('.githooks')
    if (process.platform !== 'win32') expect(statSync(path.join(cwd, hook)).mode & 0o777).toBe(0o755)
  })

  it('runs checks in order, selects staged specs only and stops on failure', () => {
    git('init', '-q')
    write('node_modules/typescript/bin/tsc', 'console.log("tsc", ...process.argv.slice(2))')
    write('scripts/check-forbidden-imports.mjs', 'console.log("imports")')
    write('scripts/check-manifest.mjs', 'console.log("manifest")')
    write('node_modules/vitest/vitest.mjs', 'console.log(JSON.stringify(process.argv.slice(2)))')
    write('tests/a b.spec.ts', '')
    write('tests/untracked.spec.ts', '')
    write('other.ts', '')
    git('add', 'other.ts')
    const checks = ['tsc --noEmit', 'imports', 'manifest']
    expect(run('check.mjs', '--staged').stdout.trim().split(/\r?\n/)).toEqual(checks)
    git('add', 'tests/a b.spec.ts')
    const sub = path.join(cwd, 'sub')
    mkdirSync(sub)
    const result = runFrom(sub, 'check.mjs', '--staged')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim().split(/\r?\n/)).toEqual([...checks, '["run","tests/a b.spec.ts"]'])
    write('scripts/check-forbidden-imports.mjs', 'process.exit(3)')
    const failed = run('check.mjs')
    expect(failed.status).toBe(3)
    expect(failed.stdout.trim()).toBe('tsc --noEmit')
  })
})

describe('per-file mutation gate', () => {
  function score(killed: number, survived: number) {
    return { mutants: [
      ...Array(killed).fill({ status: 'Killed' }),
      ...Array(survived).fill({ status: 'Survived' }),
    ] }
  }

  function report(files: object, ...args: string[]) {
    write('mutation.json', JSON.stringify({ files }))
    return run('run-mutation-parallel.mjs', '--report', 'mutation.json', ...args)
  }

  it('rejects malformed options, config and reports with actionable errors', () => {
    write('stryker.config.json', 'null')
    expect(run('run-mutation-parallel.mjs', 'a.ts').stderr).toContain('mutate')
    write('stryker.config.json', '{"mutate":[]}')
    for (const [flag, value] of [['--jobs', '1e0'], ['--report', ' '], ['--from-git', ' ']] as const) {
      const result = run('run-mutation-parallel.mjs', flag, value)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(flag)
    }
    write('mutation.json', 'null')
    const empty = run('run-mutation-parallel.mjs', '--report', 'mutation.json')
    expect(empty.status).toBe(1)
    expect(empty.stderr).toContain('Mutation report contains no files')
    const bad = report({ 'bad.ts': { mutants: [null] } })
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain('Unknown mutant status in bad.ts')
  })

  it('skips an empty Git diff and ignores deleted mutation targets', () => {
    git('init', '-q', '-b', 'main')
    // Import two snapshots in the temp repo without invoking any user hooks.
    execFileSync('git', ['fast-import', '--quiet'], {
      cwd, env, input: [
        'commit refs/heads/main', 'committer Fixture <fixture@example.org> 1 +0000', 'data 0',
        'M 100644 inline deleted.ts', 'data 0', '',
        'commit refs/heads/main', 'committer Fixture <fixture@example.org> 2 +0000', 'data 0',
        'D deleted.ts', '', 'done', '',
      ].join('\n'),
    })
    write('stryker.config.json', JSON.stringify({ mutate: ['deleted.ts'] }))
    for (const base of ['HEAD', 'HEAD^']) {
      const result = run('run-mutation-parallel.mjs', '--from-git', base)
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout.trim()).toBe('SKIP (0 mutatable files changed)')
      expect(existsSync(lock)).toBe(false)
    }
  })

  it('reports a failed Stryker process without a secondary missing-report error', () => {
    write('a.ts', '')
    write('stryker.config.json', JSON.stringify({ mutate: ['a.ts'] }))
    write('node_modules/@stryker-mutator/core/bin/stryker.js', 'process.exit(7)')
    const result = run('run-mutation-parallel.mjs', 'a.ts')
    expect(result.status).toBe(1)
    expect(result.stderr.trim()).toBe('Stryker failed for a.ts (exit 7)')
    expect(existsSync(lock)).toBe(false)
  })

  it('resolves mutation targets from a subdirectory and matches absolute report paths', () => {
    git('init', '-q')
    write('sub/sample.ts', '')
    write('stryker.config.json', JSON.stringify({ mutate: ['sub/sample.ts'] }))
    write('node_modules/@stryker-mutator/core/bin/stryker.js', `
      const fs = require('node:fs')
      const config = JSON.parse(fs.readFileSync(process.argv[3]))
      const file = config.mutate[0]
      require('node:assert/strict').equal(file, 'sub/sample.ts')
      const absolute = require('node:path').resolve(file)
      const key = process.platform === 'win32' ? absolute.toUpperCase() : absolute
      const files = { [key]: { mutants: [{ status: 'Killed' }] } }
      fs.writeFileSync(config.jsonReporter.fileName, JSON.stringify({ files }))
    `)
    const result = runFrom(path.join(cwd, 'sub'), 'run-mutation-parallel.mjs', 'sample.ts')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('100.00% (1/1')
    expect(existsSync(lock)).toBe(false)
  })

  it('fails the 75% file even with 205/220 detected overall', () => {
    const result = report({ 'a.ts': score(190, 10), 'commands.ts': score(15, 5) })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('95.00% (190/200, survived=10, noCov=0) a.ts')
    expect(result.stdout).toContain('75.00% (15/20, survived=5, noCov=0) commands.ts')
  })

  it('includes timeouts and uncovered mutants, excluding errors and ignored mutants', () => {
    const statuses = ['Killed', 'Killed', 'Killed', 'Timeout', 'NoCoverage',
      'Ignored', 'CompileError', 'RuntimeError']
    const files = { 'a.ts': score(9, 1), 'b.ts': { mutants: statuses.map(status => ({ status })) } }
    const result = report(files)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('80.00% (4/5, survived=0, noCov=1) b.ts')
    expect(report(files, '--threshold', '80.01').status).toBe(1)
  })

  it('requires files and valid mutants, with an explicit exception for zero mutants', () => {
    const files = { 'ignored.ts': { mutants: [{ status: 'Ignored' }] } }
    expect(report({}).status).toBe(1)
    expect(report({}, '--allow-zero-mutants').status).toBe(1)
    expect(report(files).status).toBe(1)
    expect(report(files, '--allow-zero-mutants').status).toBe(0)
    expect(report({ 'bad.ts': {} }, '--allow-zero-mutants').status).toBe(1)
  })

  it('runs two isolated Stryker jobs under one lock, reports both scores and cleans up', () => {
    const files = ['a.ts', 'b.ts']
    for (const file of files) write(file, '')
    write('stryker.config.json', JSON.stringify({ mutate: files, concurrency: 1 }))
    // Only the fixture has this CLI. Both jobs must start before either can finish.
    write('node_modules/@stryker-mutator/core/bin/stryker.js', `
      const fs = require('node:fs')
      const assert = require('node:assert/strict')
      const [command, configPath] = process.argv.slice(2)
      assert.equal(command, 'run')
      const config = JSON.parse(fs.readFileSync(configPath))
      const { token, label } = JSON.parse(fs.readFileSync(process.env.FACTORY_HEAVY_LOCK_PATH))
      assert.equal(label, 'mutation')
      assert.ok(token && token === process.env.FACTORY_HEAVY_LOCK_TOKEN)
      assert.equal(config.mutate.length, 1)
      const file = config.mutate[0]
      const report = config.jsonReporter.fileName
      fs.mkdirSync(config.tempDirName, { recursive: true })
      fs.writeFileSync(file + '.log', JSON.stringify([configPath, config.tempDirName, report]))
      const peer = (file === 'a.ts' ? 'b.ts' : 'a.ts') + '.log'
      const deadline = Date.now() + 2000
      const timer = setInterval(() => {
        if (Date.now() > deadline) throw new Error('Peer never started')
        if (!fs.existsSync(peer)) return
        clearInterval(timer)
        const status = file === 'a.ts' ? 'Killed' : 'Survived'
        fs.mkdirSync(require('node:path').dirname(report), { recursive: true })
        fs.writeFileSync(report, JSON.stringify({ files: { [file]: { mutants: [{status}] } } }))
      }, 10)
    `)
    const result = run('run-mutation-parallel.mjs', ...files)
    expect(result.status).toBe(1)
    expect(result.stdout, result.stderr).toContain('100.00% (1/1, survived=0, noCov=0) a.ts')
    expect(result.stdout).toContain('0.00% (0/1, survived=1, noCov=0) b.ts')
    const paths = files.flatMap(file =>
      JSON.parse(readFileSync(path.join(cwd, file + '.log'), 'utf8')) as string[])
    expect(new Set(paths).size).toBe(6)
    for (const file of paths) expect(existsSync(path.resolve(cwd, file))).toBe(false)
    expect(existsSync(lock)).toBe(false)
  })
})

describe('Instinct UTF-16 budget', () => {
  it('requires string text and decimal budgets before opening any files', async () => {
    const moduleUrl = pathToFileURL(path.join(scriptsDir, 'check-instinct-budget.mjs')).href
    const { checkInstinctBudget } = await import(moduleUrl)
    expect(() => checkInstinctBudget(Buffer.from('x'))).toThrow(TypeError)
    for (const [flag, value] of [['--overhead-utf16', ''], ['--max-utf16', '   ']] as const) {
      const result = run('check-instinct-budget.mjs', flag, value, 'missing.txt')
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('non-negative integers')
      expect(result.stderr).not.toContain('ENOENT')
      expect(result.stdout).toBe('')
    }
  })

  it('measures later files after a read error and preserves the failure exit code', () => {
    write('a.txt', 'a')
    write('b.txt', 'bb')
    const result = run('check-instinct-budget.mjs', 'a.txt', 'missing.txt', 'b.txt')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('missing.txt: ENOENT')
    expect(result.stdout.trim().split(/\r?\n/)).toEqual([
      'a.txt: 1321/3740 UTF-16 units (OK)', 'b.txt: 1322/3740 UTF-16 units (OK)',
    ])
  })

  it('counts astral characters twice and adds the wrapper unless raw', () => {
    write('fits', '😀'.repeat(1210))
    write('over', '😀'.repeat(1210) + 'x')
    const result = run('check-instinct-budget.mjs', 'fits', 'over')
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('fits: 3740/3740 UTF-16 units (OK)')
    expect(result.stdout).toContain('over: 3741/3740 UTF-16 units (OVER_LIMIT)')
    expect(run('check-instinct-budget.mjs', 'fits').status).toBe(0)
    expect(run('check-instinct-budget.mjs', '--raw', '--max-utf16', '2421', 'over').status).toBe(0)
    expect(run('check-instinct-budget.mjs', '--overhead-utf16', '1321', 'fits').status).toBe(1)
  })
})
