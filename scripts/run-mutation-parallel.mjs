import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { withHeavyLock } from './host-lock.mjs'

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function scoreFile(file, mutants, { threshold, allowZero }) {
  if (!Array.isArray(mutants)) throw new Error(`Missing mutants for ${file}`)
  const counts = {
    Killed: 0, Timeout: 0, Survived: 0, NoCoverage: 0, Ignored: 0, CompileError: 0, RuntimeError: 0,
  }
  for (const mutant of mutants) {
    const status = mutant?.status
    if (!Object.hasOwn(counts, status)) throw new Error(`Unknown mutant status in ${file}: ${status}`)
    counts[status]++
  }
  const detected = counts.Killed + counts.Timeout
  const total = detected + counts.Survived + counts.NoCoverage
  const score = total ? 100 * detected / total : 0
  const details = `${detected}/${total}, survived=${counts.Survived}, noCov=${counts.NoCoverage}`
  return {
    line: `${score.toFixed(2)}% (${details}) ${file}`,
    passed: total ? score >= threshold : allowZero,
  }
}

function readReport(report, options, expectedFile) {
  const parsed = readJson(report)
  const files = parsed && typeof parsed === 'object' && parsed.files
  if (!files || typeof files !== 'object' || Array.isArray(files) || !Object.keys(files).length) {
    throw new Error('Mutation report contains no files')
  }
  if (expectedFile && !Object.keys(files).some(file =>
    pathKey(relativePath(options.repoRoot, file)) === pathKey(expectedFile))) {
    throw new Error(`Mutation report missing ${expectedFile}`)
  }
  return Object.entries(files).map(([file, entry]) => scoreFile(file, entry?.mutants, options))
}

function projectRoot() {
  if (existsSync('stryker.config.json')) return realpathSync.native(process.cwd())
  const repo = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  })
  return realpathSync.native((repo.status === 0 && repo.stdout.trim()) || process.cwd())
}

function relativePath(repoRoot, file) {
  const absolute = path.resolve(repoRoot, file)
  // Expand Windows 8.3 aliases, but allow deleted files to remain in the config.
  const full = existsSync(absolute) ? realpathSync.native(absolute) : absolute
  return path.relative(repoRoot, full).split(path.sep).join('/')
}

function pathKey(file) {
  return process.platform === 'win32' ? file.toLowerCase() : file
}

function targets(repoRoot, config, positionals, values) {
  if (!Array.isArray(config?.mutate)) throw new Error('Expected a mutate array in stryker.config.json')
  const listed = new Set(config.mutate.map(file => pathKey(relativePath(repoRoot, file))))
  let files = [...new Set(positionals.map(file => relativePath(repoRoot, path.resolve(file))))]
  const base = values['from-git']
  if (base !== undefined) {
    const diff = execFileSync('git', [
      'diff', '--name-only', '--relative', '--diff-filter=ACMR', '-z', '--end-of-options', `${base}...HEAD`, '--',
    ], { cwd: repoRoot, encoding: 'utf8' })
    files = diff.split('\0').filter(file => file && listed.has(pathKey(file)))
  } else if (!files.length) {
    throw new Error('Expected file paths or --from-git <baseRef>')
  }
  for (const file of files) {
    if (!values['allow-unlisted'] && !listed.has(pathKey(file))) {
      throw new Error(`File is not in stryker.config.json mutate: ${file}`)
    }
    const absolute = path.resolve(repoRoot, file)
    const resolved = path.relative(repoRoot, realpathSync.native(absolute))
    if (resolved.startsWith(`..${path.sep}`) || path.isAbsolute(resolved) || !statSync(absolute).isFile()) {
      throw new Error(`Expected a project file: ${file}`)
    }
  }
  return files
}

async function mutate(file, config, options, lock) {
  // Keep other workers' sandboxes outside Stryker's project discovery tree.
  const dir = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'factory-mutate-'))
  try {
    const slug = path.basename(file).replace(/[^a-zA-Z0-9_-]/g, '_')
    const configPath = path.join(dir, `stryker.${slug}.json`)
    const report = path.join(dir, 'mutation.json')
    writeFileSync(configPath, JSON.stringify({
      ...config,
      mutate: [file],
      tempDirName: path.join(dir, 'sandbox'),
      reporters: ['json'],
      jsonReporter: { fileName: report },
      // Apply the requested threshold once, using the same calculation as CI.
      thresholds: { ...config.thresholds, break: 0 },
    }))
    const cli = path.join(options.repoRoot, 'node_modules/@stryker-mutator/core/bin/stryker.js')
    const status = await lock.runCommand(process.execPath, [cli, 'run', configPath], { cwd: options.repoRoot })
    if (status !== 0) {
      console.error(`Stryker failed for ${file} (exit ${status})`)
      if (!existsSync(report)) return { rows: [], passed: false }
    }
    const rows = readReport(report, options, file)
    return { rows, passed: status === 0 && rows.every(row => row.passed) }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function runBatch(files, config, options, lock) {
  const queue = files.entries()
  const results = files.map(() => ({ rows: [], passed: false }))
  async function worker() {
    for (const [index, file] of queue) {
      if (lock.signal.aborted) return
      try {
        results[index] = await mutate(file, config, options, lock)
      } catch (error) {
        console.error(`${file}: ${error.message}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(files.length, options.jobs) }, worker))
  for (const result of results) {
    for (const row of result.rows) console.log(row.line)
  }
  return !lock.signal.aborted && results.every(result => result.passed)
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      report: { type: 'string' },
      jobs: { type: 'string', default: '2' },
      threshold: { type: 'string', default: '80' },
      'from-git': { type: 'string' },
      'allow-unlisted': { type: 'boolean' },
      'allow-zero-mutants': { type: 'boolean' },
    },
  })
  const threshold = Number(values.threshold)
  if (!values.threshold.trim() || !Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
    throw new Error('Expected --threshold between 0 and 100')
  }
  const jobs = /^\d+$/.test(values.jobs) ? Number(values.jobs) : NaN
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 4) throw new Error('Expected --jobs from 1 to 4')
  const options = { threshold, jobs, allowZero: values['allow-zero-mutants'] ?? false }
  if (values.report !== undefined) {
    if (!values.report.trim()) throw new Error('Expected a non-empty --report path')
    if (positionals.length || values['from-git'] !== undefined) throw new Error('Unexpected targets with --report')
    const rows = readReport(values.report, options)
    for (const row of rows) console.log(row.line)
    return rows.every(row => row.passed)
  }

  const base = values['from-git']
  if (base !== undefined && (!base.trim() || positionals.length)) {
    throw new Error('Supply either --from-git <baseRef> or file paths')
  }
  const repoRoot = projectRoot()
  const config = readJson(path.join(repoRoot, 'stryker.config.json'))
  const files = targets(repoRoot, config, positionals, values)
  if (!files.length) {
    console.log('SKIP (0 mutatable files changed)')
    return true
  }
  return withHeavyLock({ label: 'mutation' }, lock => runBatch(files, config, { ...options, repoRoot }, lock))
}

try {
  if (!await main()) process.exitCode = 1
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
