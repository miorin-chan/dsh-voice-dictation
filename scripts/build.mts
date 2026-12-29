/**
 * Compile src/ to dist/ with tsc and optional declarative post-processing.
 *
 * Reads optional `package.json#dsh.build` fields:
 *   inlineCss      map of emitted dist file -> `{ specifier, source }` CSS inlining rules
 *   bundleEntries  `{ entries, external?, format?, target? }` esbuild bundle pass into outDir
 *
 * Executable `bin` targets under `dist/` are marked `0o755`.
 *
 *   node scripts/build.mts           write dist/
 *   node scripts/build.mts --check   fail when dist/ is missing, extra, or stale
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

interface InlineCssRule {
  readonly specifier: string
  readonly source: string
}

interface BundleEntriesConfig {
  readonly entries: readonly string[]
  readonly external?: readonly string[]
  readonly format?: 'esm' | 'cjs'
  readonly target?: string
}

interface PackageManifest {
  readonly bin?: string | Readonly<Record<string, string>>
  readonly dsh?: {
    readonly build?: {
      readonly inlineCss?: Readonly<Record<string, InlineCssRule>>
      readonly bundleEntries?: BundleEntriesConfig
    }
  }
}

interface EsbuildApi {
  readonly buildSync: (options: {
    readonly absWorkingDir: string
    readonly entryPoints: string[]
    readonly outdir: string
    readonly bundle: boolean
    readonly external: string[]
    readonly format: 'esm' | 'cjs'
    readonly target: string
  }) => unknown
}

const root = fileURLToPath(new URL('..', import.meta.url))
const dist = join(root, 'dist')
const pkgRequire = createRequire(join(root, 'package.json'))
const tsc = pkgRequire.resolve('typescript/bin/tsc')
const buildTsconfig = join(root, 'tsconfig.build.json')
const tsconfigPath = existsSync(buildTsconfig) ? buildTsconfig : join(root, 'tsconfig.json')
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as PackageManifest
const check = process.argv.includes('--check')

async function compile(outDir: string): Promise<void> {
  execFileSync(process.execPath, [tsc, '-p', tsconfigPath, '--outDir', outDir], {
    cwd: root,
    stdio: 'inherit',
  })

  const inlineCss = pkg.dsh?.build?.inlineCss
  if (inlineCss !== undefined) {
    for (const [emittedRel, { specifier, source }] of Object.entries(inlineCss)) {
      const emittedPath = join(outDir, emittedRel)
      const [js, css] = await Promise.all([
        readFile(emittedPath, 'utf8'),
        readFile(join(root, source), 'utf8'),
      ])
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const importPattern = new RegExp(`import\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s+from\\s+['"]${escaped}['"];?`)
      const updated = js.replace(importPattern, (_, ident: string) => `const ${ident} = ${JSON.stringify(css)};`)
      if (updated === js) {
        throw new Error(`Missing stylesheet import ${JSON.stringify(specifier)} in ${emittedRel}`)
      }
      await writeFile(emittedPath, updated)
    }
  }

  const bundleEntries = pkg.dsh?.build?.bundleEntries
  if (bundleEntries !== undefined) {
    const { buildSync } = pkgRequire('esbuild') as EsbuildApi
    buildSync({
      absWorkingDir: root,
      entryPoints: [...bundleEntries.entries],
      outdir: outDir,
      bundle: true,
      external: bundleEntries.external ? [...bundleEntries.external] : [],
      format: bundleEntries.format ?? 'esm',
      target: bundleEntries.target ?? 'es2022',
    })
  }

  const binEntries = typeof pkg.bin === 'string'
    ? [pkg.bin]
    : pkg.bin && typeof pkg.bin === 'object'
      ? Object.values(pkg.bin)
      : []
  for (const rawPath of binEntries) {
    if (typeof rawPath !== 'string') continue
    const normalized = rawPath.replace(/^\.\//, '')
    if (!normalized.startsWith('dist/')) continue
    const relUnderDist = normalized.slice('dist/'.length)
    if (relUnderDist !== '' && !relUnderDist.split('/').includes('..')) {
      await chmod(join(outDir, relUnderDist), 0o755)
    }
  }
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
  const stage = await mkdtemp(join(tmpdir(), 'dsh-package-build-check-'))
  try {
    await compile(stage)
    const [expected, actual] = await Promise.all([snapshot(stage), snapshot(dist)])
    const stale = [...new Set([...expected.keys(), ...actual.keys()])]
      .sort()
      .filter(key => {
        const exp = expected.get(key)
        const act = actual.get(key)
        return exp === undefined || act === undefined || !exp.equals(act)
      })
    for (const key of stale) console.error(`dist/${key} is missing, extra, or stale. Run pnpm run build.`)
    if (stale.length > 0) process.exitCode = 1
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
} else {
  await rm(dist, { recursive: true, force: true })
  await compile(dist)
}
