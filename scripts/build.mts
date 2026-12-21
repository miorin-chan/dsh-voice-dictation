/**
 * Compile src/ to dist/ with tsc.
 *
 *   node scripts/build.mts           write dist/
 *   node scripts/build.mts --check   fail when dist/ is missing or stale
 */

import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const dist = join(root, 'dist')
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const check = process.argv.includes('--check')

function compile(outDir: string): void {
  execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json'), '--outDir', outDir], {
    cwd: root,
    stdio: 'inherit',
  })
  // Inline only the matching algorithm. Keep all local modules shared between the two entries.
  buildSync({
    absWorkingDir: root, entryPoints: ['src/refinement.ts'], outfile: join(outDir, 'refinement.js'),
    bundle: true, format: 'esm', target: 'es2022', external: ['./insert-draft.js'],
  })
}

async function snapshot(dir: string, prefix = ''): Promise<Map<string, Buffer>> {
  let entries
  try {
    entries = await readdir(join(dir, prefix), { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw error
  }
  const nested = await Promise.all(entries.map(async entry => {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) return [...await snapshot(dir, path)]
    return entry.isFile() ? [[path, await readFile(join(dir, path))] as const] : []
  }))
  return new Map(nested.flat())
}

if (check) {
  const stage = await mkdtemp(join(tmpdir(), 'dsh-voice-dictation-check-'))
  try {
    compile(stage)
    const [expected, actual] = await Promise.all([snapshot(stage), snapshot(dist)])
    const stale = [...new Set([...expected.keys(), ...actual.keys()])]
      .sort()
      .filter(key => !(expected.get(key)?.equals(actual.get(key) ?? Buffer.alloc(0)) && actual.has(key)))
    for (const key of stale) console.error(`dist/${key} is missing, extra, or stale. Run npm run build.`)
    if (stale.length > 0) process.exitCode = 1
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
} else {
  await rm(dist, { recursive: true, force: true })
  compile(dist)
}
