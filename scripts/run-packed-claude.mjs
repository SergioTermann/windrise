import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tgz = join(root, 'claude-code-2.1.88.tgz')
const unpackDir = join(root, '.claude-code-packed')
const cli = join(unpackDir, 'package', 'cli.js')
const builtCli = join(root, 'dist', 'claude.js')

if (!existsSync(tgz)) {
  if (!existsSync(builtCli)) {
    const build = spawnSync(process.execPath, [join(root, 'scripts', 'build.mjs')], {
      stdio: 'inherit',
      env: process.env,
    })
    if (build.status !== 0) process.exit(build.status ?? 1)
  }
  const child = spawnSync(process.execPath, [builtCli, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: process.env,
  })
  process.exit(child.status ?? 1)
}

if (!existsSync(cli)) {
  mkdirSync(unpackDir, { recursive: true })
  const extract = spawnSync('tar', ['-xzf', tgz, '-C', unpackDir], {
    stdio: 'inherit',
  })
  if (extract.status !== 0) process.exit(extract.status ?? 1)
}

const child = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
})

process.exit(child.status ?? 1)
