import { spawnSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

parseArgs({ options: {}, allowPositionals: false })
const repo = spawnSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
})
if (repo.error) throw repo.error
const root = repo.status === 0 && repo.stdout.trim()
if (root) {
  try {
    chmodSync(path.join(root, '.githooks', 'pre-commit'), 0o755)
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
  }
  const result = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}
