#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const checkedFiles = []

for (const dir of ['scripts', 'windops']) {
  for (const file of listMjs(join(root, dir))) {
    checkedFiles.push(file)
    run(process.execPath, ['--check', file])
  }
}

run(process.execPath, [join(root, 'scripts', 'build.mjs'), '--check'])

console.log(`Windrise typecheck passed: ${checkedFiles.length} .mjs files and build graph verified.`)

function listMjs(dir) {
  const files = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    const stats = statSync(path)
    if (stats.isDirectory()) {
      files.push(...listMjs(path))
    } else if (entry.endsWith('.mjs')) {
      files.push(path)
    }
  }
  return files.sort()
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
