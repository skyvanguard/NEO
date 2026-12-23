import { readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * The unbuilt worker is loaded by path through Node's type stripping, outside every dev-time
 * module runner. That works only while its whole source closure stays loadable by plain Node: no
 * workspace package (a fresh checkout has no built `lib/` to resolve it to), relative imports that
 * name their `.ts` file, and third-party imports this package itself declares. This test walks the
 * closure from `src/worker.ts` and holds every import to that; extraction.spec.ts boots the result.
 */

const srcDir = fileURLToPath(new URL('../src/', import.meta.url))
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> }
const IMPORT = /^\s*(?:import|export)\s(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm
const TYPE_ONLY = /^\s*(?:import|export)\s+type\s/

interface Edge {
  readonly from: string
  readonly specifier: string
  readonly typeOnly: boolean
}

/** Every import and re-export statement of the files reachable from `entry` through runtime imports. */
function closure(entry: string): { files: string[]; edges: Edge[] } {
  const files: string[] = []
  const edges: Edge[] = []
  const queue = [entry]
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (files.includes(file)) continue
    files.push(file)
    for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const specifier = match[1] as string
      const typeOnly = TYPE_ONLY.test(match[0])
      edges.push({ from: relative(srcDir, file), specifier, typeOnly })
      // A type-only import is erased before the worker runs, so it pulls nothing in.
      if (specifier.startsWith('.') && !typeOnly) queue.push(join(dirname(file), specifier))
    }
  }
  return { files: files.map(file => relative(srcDir, file)).sort(), edges }
}

/** The package a bare specifier belongs to: `defuddle/node` → `defuddle`, `@scope/name/x` → `@scope/name`. */
function packageOf(specifier: string): string {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0] as string
}

describe('the source closure of the extraction worker', () => {
  const { files, edges } = closure(join(srcDir, 'worker.ts'))

  it('is the worker entry and the pure extraction modules, and nothing of the host side', () => {
    expect(files).toEqual(['bounds.ts', 'extract.ts', 'html-markdown.ts', 'pdf.ts', 'readable.ts', 'worker.ts'])
  })

  it('imports relative modules by their .ts file name', () => {
    const relativeEdges = edges.filter(edge => edge.specifier.startsWith('.'))
    expect(relativeEdges.length).toBeGreaterThan(0)
    for (const edge of relativeEdges) expect(edge.specifier, `${edge.from} imports ${edge.specifier}`).toMatch(/^\.\/[\w-]+\.ts$/)
  })

  it('imports only Node built-ins and packages this package declares, never a workspace package', () => {
    const declared = Object.entries(manifest.dependencies).filter(([, range]) => !range.startsWith('workspace:')).map(([name]) => name)
    const bare = edges.filter(edge => !edge.specifier.startsWith('.') && !edge.typeOnly)
    expect(bare.length).toBeGreaterThan(0)
    for (const edge of bare) {
      const allowed = edge.specifier.startsWith('node:')
        ? builtinModules.includes(edge.specifier.slice('node:'.length))
        : declared.includes(packageOf(edge.specifier))
      expect(allowed, `${edge.from} imports ${edge.specifier}`).toBe(true)
    }
    expect(bare.map(edge => packageOf(edge.specifier)).filter(name => name.startsWith('@neo/'))).toEqual([])
  })
})
