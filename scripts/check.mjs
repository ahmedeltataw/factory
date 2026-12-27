import { execFileSync, spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { staged: { type: 'boolean' } }, allowPositionals: false })
const repo = spawnSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
})
const root = (repo.status === 0 && repo.stdout.trim()) || process.cwd()

function cleanGitEnv() {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key]
  }
  return env
}

function run(args, env = process.env) {
  const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run(['./node_modules/typescript/bin/tsc', '--noEmit'])
run(['scripts/check-forbidden-imports.mjs'])
run(['scripts/check-manifest.mjs'])

if (values.staged) {
  const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    { cwd: root, encoding: 'utf8' })
  const specs = staged.split('\0').filter(file => file.endsWith('.spec.ts'))
    .map(file => file.startsWith('-') ? `./${file}` : file)
  if (specs.length) run(['./node_modules/vitest/vitest.mjs', 'run', ...specs], cleanGitEnv())
}
