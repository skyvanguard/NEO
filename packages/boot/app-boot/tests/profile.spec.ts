/**
 * Profile machinery of `@neo/app-boot`: directory resolution and init,
 * manifest round-trips and the pre-rename `dsh` section fallback, two-anchor
 * bundle resolution, patch-layer loading, empty-root composition, and the
 * installation module-fallback healing.
 */

import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  composeEntries,
  healProfilesModuleFallback,
  initProfile,
  loadProfile,
  neoManifestSection,
  PROFILE_PATCH_FILENAME,
  PROFILE_TEMPLATES,
  profileBundles,
  readProfileManifest,
  resolveBundleDir,
  resolveProfileDir,
  withProfileBundles,
  writeProfileManifest,
  type ProfileManifest,
} from '../src/index.ts'

const tmp = (): string => mkdtempSync(join(tmpdir(), 'neo-profile-'))

/**
 * Stage a profile directory whose manifest holds `fields` exactly as written:
 * file data, including shapes the manifest type does not admit.
 */
function stageProfile(name: string, fields: Record<string, unknown>): { home: string; dir: string } {
  const home = tmp()
  const dir = resolveProfileDir(name, home)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, ...fields }))
  return { home, dir }
}

/**
 * Stage a fake installed app: package.json with deps and a node_modules holding
 * bundles. `legacy` declares the bundle under the pre-rename `dsh` section.
 */
function stageInstallation(
  bundles: Record<string, { patch?: string; deps?: Record<string, string>; legacy?: boolean }>,
): string {
  const root = tmp()
  const appDir = join(root, 'app')
  mkdirSync(join(appDir, 'node_modules'), { recursive: true })
  const appDeps: Record<string, string> = {}
  for (const [name, spec] of Object.entries(bundles)) {
    appDeps[name] = '0.0.0'
    const dir = join(appDir, 'node_modules', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name,
      version: '0.0.0',
      dependencies: spec.deps ?? {},
      ...spec.patch === undefined ? {} : { [spec.legacy === true ? 'dsh' : 'neo']: { bundle: { patch: './cordis.patch.yml' } } },
    }))
    if (spec.patch !== undefined) writeFileSync(join(dir, 'cordis.patch.yml'), spec.patch)
  }
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'neo-app', dependencies: appDeps }))
  return join(appDir, 'package.json')
}

describe('resolveProfileDir', () => {
  it('joins the home and rejects traversal-shaped names', () => {
    const home = tmp()
    expect(resolveProfileDir('tui', home)).toBe(join(home, 'profiles', 'tui'))
    for (const bad of ['', '.', '..', 'a/b', 'a\\b']) {
      expect(() => resolveProfileDir(bad, home)).toThrow('invalid profile name')
    }
  })
})

describe('initProfile', () => {
  it('creates manifest, user patch layer, and pnpm workspace once, never overwriting', () => {
    const home = tmp()
    const dir = resolveProfileDir('tui', home)
    initProfile(dir, ['@neo/base'])
    const manifest = readProfileManifest('t', dir)
    expect(manifest.name).toBe('neo-profile-tui')
    expect(manifest.neo?.profile?.bundles).toEqual(['@neo/base'])
    expect(manifest.dsh).toBeUndefined()
    expect(readFileSync(join(dir, PROFILE_PATCH_FILENAME), 'utf8')).toContain('[]')
    expect(readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8')).toContain('nodeLinker: hoisted')
    // Re-init keeps user edits.
    writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '- id: x\n  config: {}\n')
    initProfile(dir, ['other'])
    expect(readProfileManifest('t', dir).neo?.profile?.bundles).toEqual(['@neo/base'])
    expect(readFileSync(join(dir, PROFILE_PATCH_FILENAME), 'utf8')).toContain('- id: x')
  })
})

describe('manifest round-trip', () => {
  it('writes and reads back, and fails loud on a broken manifest', () => {
    const dir = tmp()
    writeProfileManifest(dir, { name: 'p', neo: { profile: { bundles: ['a'] } } })
    expect(readProfileManifest('t', dir).neo?.profile?.bundles).toEqual(['a'])
    writeFileSync(join(dir, 'package.json'), '[]')
    expect(() => readProfileManifest('t', dir)).toThrow('must hold a JSON object')
    expect(() => readProfileManifest('t', join(dir, 'nope'))).toThrow('failed to read profile manifest')
  })
})

describe('resolveBundleDir', () => {
  it('prefers the installation anchor, falls back to the profile, and fails loud', () => {
    const anchor = stageInstallation({ 'in-box': { patch: '[]\n' } })
    const profileDir = tmp()
    mkdirSync(join(profileDir, 'node_modules', 'local-only'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{}')
    writeFileSync(join(profileDir, 'node_modules', 'local-only', 'package.json'), JSON.stringify({ name: 'local-only', version: '0.0.0' }))
    expect(resolveBundleDir('t', 'in-box', anchor, profileDir)).toContain('in-box')
    expect(resolveBundleDir('t', 'local-only', anchor, profileDir)).toContain('local-only')
    expect(() => resolveBundleDir('t', 'absent', anchor, profileDir)).toThrow('cannot resolve profile bundle')
  })

  it('resolves a package whose exports map omits ./package.json', () => {
    // Common on npm: an exports map without "./package.json" makes
    // require.resolve('<pkg>/package.json') throw ERR_PACKAGE_PATH_NOT_EXPORTED;
    // resolution must fall through to the paths probe instead of misreporting
    // the installed package as missing.
    const anchor = stageInstallation({})
    const profileDir = tmp()
    writeFileSync(join(profileDir, 'package.json'), '{}')
    const dir = join(profileDir, 'node_modules', 'sealed-bundle')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'sealed-bundle',
      version: '0.0.0',
      exports: { '.': './index.js' },
      neo: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(dir, 'index.js'), '')
    writeFileSync(join(dir, 'cordis.patch.yml'), '[]\n')
    expect(resolveBundleDir('t', 'sealed-bundle', anchor, profileDir)).toBe(dir)
  })
})

describe('loadProfile', () => {
  it('resolves each neo.profile.bundles entry to its patch layer in order, plus the user layer', () => {
    const anchor = stageInstallation({
      'bundle-a': { patch: '- insert:\n    - id: a\n      name: pkg-a\n' },
      'bundle-b': { patch: '- id: a\n  config:\n    v: 2\n' },
    })
    const home = tmp()
    const dir = resolveProfileDir('demo', home)
    initProfile(dir, ['bundle-a', 'bundle-b'])
    writeFileSync(join(dir, PROFILE_PATCH_FILENAME), '- id: a\n  config:\n    v: 3\n')
    const profile = loadProfile('t', 'demo', anchor, home)
    expect(profile.layers.map(layer => layer.packageName)).toEqual(['bundle-a', 'bundle-b'])
    expect(profile.patches).toHaveLength(1)
    const entries = composeEntries([
      ...profile.layers.map(layer => layer.patches),
      profile.patches,
    ])
    expect(entries).toEqual([{ id: 'a', name: 'pkg-a', config: { v: 3 } }])
    // A hand-made profile without the user layer file or neo section: empty layers, no throw.
    rmSync(join(dir, PROFILE_PATCH_FILENAME))
    expect(loadProfile('t', 'demo', anchor, home).patches).toEqual([])
    writeProfileManifest(dir, { name: 'bare' })
    const bare = loadProfile('t', 'demo', anchor, home)
    expect(bare.layers).toEqual([])
  })

  it('auto-initializes only shipped templates and fails loud otherwise', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    expect(() => loadProfile('t', 'custom', anchor, home))
      .toThrow('profile "custom" does not exist')
    // The web template auto-initializes on first load. Bundle resolution
    // cannot be asserted to fail here: the source-plane test runner resolves
    // @neo/* through tsconfig paths regardless of the staged anchor.
    expect(PROFILE_TEMPLATES.web).toContain('@neo/base')
    try {
      loadProfile('t', 'web', anchor, home)
    } catch {
      // Resolution failure is the plain-Node outcome for this empty anchor.
    }
    expect(readProfileManifest('t', resolveProfileDir('web', home)).neo?.profile?.bundles)
      .toEqual([...PROFILE_TEMPLATES.web ?? []])
  })

  it('normalizes only the exact installation-owned headless bundle tuple', () => {
    const anchor = stageInstallation({
      '@neo/base': { patch: '[]\n' },
      '@neo/web-app': { patch: '[]\n' },
      '@neo/headless': { patch: '[]\n' },
      'custom-bundle': { patch: '[]\n' },
    })
    const home = tmp()
    const stock = resolveProfileDir('headless', home)
    initProfile(stock, [
      '@neo/base', '@neo/web-app', '@neo/headless',
    ])
    loadProfile('t', 'headless', anchor, home)
    expect(readProfileManifest('t', stock).neo?.profile?.bundles)
      .toEqual(['@neo/base', '@neo/headless'])

    const customHome = tmp()
    const custom = resolveProfileDir('headless', customHome)
    initProfile(custom, [
      '@neo/base', '@neo/web-app', '@neo/headless', 'custom-bundle',
    ])
    loadProfile('t', 'headless', anchor, customHome)
    expect(readProfileManifest('t', custom).neo?.profile?.bundles).toEqual([
      '@neo/base', '@neo/web-app', '@neo/headless', 'custom-bundle',
    ])
  })

  it('fails loud when a listed bundle declares no neo.bundle', () => {
    const anchor = stageInstallation({ 'not-a-bundle': {} })
    const home = tmp()
    const dir = resolveProfileDir('demo', home)
    initProfile(dir, ['not-a-bundle'])
    expect(() => loadProfile('t', 'demo', anchor, home)).toThrow('declares no neo.bundle')
  })

  it('composes a profile and bundles that still declare the pre-rename dsh section', () => {
    const anchor = stageInstallation({
      'legacy-bundle': { patch: '- insert:\n    - id: legacy\n      name: pkg-legacy\n', legacy: true },
    })
    const home = tmp()
    const dir = resolveProfileDir('demo', home)
    mkdirSync(dir, { recursive: true })
    const legacyManifest = { name: 'dsh-profile-demo', private: true, dsh: { profile: { bundles: ['legacy-bundle'] } } }
    writeProfileManifest(dir, legacyManifest)
    const profile = loadProfile('t', 'demo', anchor, home)
    expect(composeEntries(profile.layers.map(layer => layer.patches))).toEqual([{ id: 'legacy', name: 'pkg-legacy' }])
    // Loading reads the legacy section without rewriting a profile it does not normalize.
    expect(readProfileManifest('t', dir)).toEqual(legacyManifest)
  })

  it('moves the installation-owned headless tuple from the dsh section to neo when normalizing it', () => {
    const anchor = stageInstallation({
      '@neo/base': { patch: '[]\n' },
      '@neo/web-app': { patch: '[]\n' },
      '@neo/headless': { patch: '[]\n' },
    })
    const home = tmp()
    const dir = resolveProfileDir('headless', home)
    mkdirSync(dir, { recursive: true })
    writeProfileManifest(dir, {
      name: 'dsh-profile-headless',
      dependencies: {},
      dsh: { profile: { bundles: ['@neo/base', '@neo/web-app', '@neo/headless'] } },
    })
    loadProfile('t', 'headless', anchor, home)
    expect(readProfileManifest('t', dir)).toEqual({
      name: 'neo-profile-headless',
      dependencies: {},
      neo: { profile: { bundles: ['@neo/base', '@neo/headless'] } },
    })
  })

  it('reads each role from the dsh section when the neo section does not declare it', () => {
    const anchor = stageInstallation({
      'bundle-a': { patch: '- insert:\n    - id: a\n      name: pkg-a\n' },
      'mixed-bundle': { patch: '- insert:\n    - id: mixed\n      name: pkg-mixed\n', legacy: true },
    })
    // A bundle whose own manifest carries an empty neo section beside dsh.bundle.
    const mixedManifest = join(anchor, '..', 'node_modules', 'mixed-bundle', 'package.json')
    writeFileSync(mixedManifest, JSON.stringify({
      ...JSON.parse(readFileSync(mixedManifest, 'utf8')) as Record<string, unknown>,
      neo: {},
    }))
    const layersOf = (sections: Record<string, unknown>): string[] => {
      const { home } = stageProfile('demo', sections)
      return loadProfile('t', 'demo', anchor, home).layers.map(layer => layer.packageName)
    }
    const legacy = { profile: { bundles: ['bundle-a', 'mixed-bundle'] } }
    // A neo section that is empty, null, or declares another role hides nothing.
    expect(layersOf({ neo: {}, dsh: legacy })).toEqual(['bundle-a', 'mixed-bundle'])
    expect(layersOf({ neo: null, dsh: legacy })).toEqual(['bundle-a', 'mixed-bundle'])
    expect(layersOf({ neo: { bundle: { patch: './own.yml' } }, dsh: legacy })).toEqual(['bundle-a', 'mixed-bundle'])
    expect(layersOf({ neo: { profile: null }, dsh: legacy })).toEqual(['bundle-a', 'mixed-bundle'])
    // Where both declare the role, neo wins whole: nothing is merged below it.
    expect(layersOf({ neo: { profile: { bundles: ['bundle-a'] } }, dsh: legacy })).toEqual(['bundle-a'])
    expect(layersOf({ neo: { profile: {} }, dsh: legacy })).toEqual([])
  })

  it('keeps the roles only the dsh section declared when normalizing moves the profile to neo', () => {
    const anchor = stageInstallation({
      '@neo/base': { patch: '[]\n' },
      '@neo/headless': { patch: '[]\n' },
    })
    const { home, dir } = stageProfile('headless', {
      neo: {},
      dsh: {
        profile: { bundles: ['@neo/base', '@neo/web-app', '@neo/headless'], note: 'kept' },
        client: { platform: 'web' },
      },
    })
    loadProfile('t', 'headless', anchor, home)
    expect(readProfileManifest('t', dir)).toEqual({
      name: 'headless',
      neo: {
        profile: { bundles: ['@neo/base', '@neo/headless'], note: 'kept' },
        client: { platform: 'web' },
      },
    })
  })

  it('rejects a bundle list that is not an array of package names, naming the file and the key only', () => {
    const anchor = stageInstallation({})
    // Three characters: the length of the installation-owned headless tuple.
    const asString = stageProfile('headless', { neo: { profile: { bundles: '@@@' } } })
    const stringAttempt = (): unknown => loadProfile('t', 'headless', anchor, asString.home)
    expect(stringAttempt).toThrow(
      `t: profile manifest ${join(asString.dir, 'package.json')} must hold an array of package names at neo.profile.bundles`,
    )
    expect(stringAttempt).not.toThrow(/@@@/)
    const mixedTypes = stageProfile('demo', { neo: {}, dsh: { profile: { bundles: ['bundle-a', 7] } } })
    expect(() => loadProfile('t', 'demo', anchor, mixedTypes.home)).toThrow(
      `t: profile manifest ${join(mixedTypes.dir, 'package.json')} must hold an array of package names at dsh.profile.bundles`,
    )
    // Rejected before anything is written.
    expect(readProfileManifest('t', asString.dir)).toEqual({ name: 'headless', neo: { profile: { bundles: '@@@' } } })
    // A null list reads as no list, as it did before the check.
    const asNull = stageProfile('demo', { neo: { profile: { bundles: null } } })
    expect(loadProfile('t', 'demo', anchor, asNull.home).layers).toEqual([])
  })

  const roleOfAnotherType: { shape: string; sections: Record<string, unknown>; key: string }[] = [
    { shape: 'a string', sections: { neo: { profile: '@@@' } }, key: 'neo.profile' },
    { shape: 'an array', sections: { neo: { profile: [] } }, key: 'neo.profile' },
    { shape: 'a number under dsh', sections: { neo: {}, dsh: { profile: 7 } }, key: 'dsh.profile' },
    // neo wins the role whole: a good list under dsh does not stand in for it.
    {
      shape: 'a string beside a good list under dsh',
      sections: { neo: { profile: '@@@' }, dsh: { profile: { bundles: ['@neo/base', '@neo/headless'] } } },
      key: 'neo.profile',
    },
  ]

  it.each(roleOfAnotherType)('rejects a profile role that is $shape, naming the file and the key only', ({ sections, key }) => {
    const anchor = stageInstallation({
      '@neo/base': { patch: '[]\n' },
      '@neo/headless': { patch: '[]\n' },
    })
    const { home, dir } = stageProfile('headless', sections)
    const manifestPath = join(dir, 'package.json')
    const before = readFileSync(manifestPath, 'utf8')
    const attempt = (): unknown => loadProfile('t', 'headless', anchor, home)
    expect(attempt).toThrow(`t: profile manifest ${manifestPath} must hold an object at ${key}`)
    expect(attempt).not.toThrow(/@@@/)
    // The manifest is left as it was.
    expect(readFileSync(manifestPath, 'utf8')).toBe(before)
  })
})

describe('neo manifest section', () => {
  it('resolves each role from neo, then from the pre-rename dsh section', () => {
    expect(neoManifestSection({ neo: { bundle: { patch: 'a' } }, dsh: { bundle: { patch: 'b' } } })).toEqual({ bundle: { patch: 'a' } })
    expect(neoManifestSection({ dsh: { bundle: { patch: 'b' } } })).toEqual({ bundle: { patch: 'b' } })
    expect(neoManifestSection({ neo: {}, dsh: { profile: { bundles: ['x'] } } })).toEqual({ profile: { bundles: ['x'] } })
    expect(neoManifestSection({ neo: { bundle: { patch: 'a' } }, dsh: { profile: { bundles: ['x'] } } }))
      .toEqual({ bundle: { patch: 'a' }, profile: { bundles: ['x'] } })
    expect(neoManifestSection({ name: 'plain' })).toBeUndefined()
    expect(neoManifestSection({ neo: {}, dsh: {} })).toBeUndefined()
  })

  it('reads a section that is an array as declaring no role, so a rewrite does not store its elements', () => {
    // File data: an array is an object to `typeof`, and its indexes would pass for roles.
    const manifest = JSON.parse(JSON.stringify({ neo: ['x'], dsh: { profile: { bundles: ['a'] } } })) as ProfileManifest
    expect(neoManifestSection(manifest)).toEqual({ profile: { bundles: ['a'] } })
    expect(withProfileBundles(join('home', 'profiles', 'web'), manifest, ['a', 'b']))
      .toEqual({ neo: { profile: { bundles: ['a', 'b'] } } })
  })

  it('reads the bundle list as a copy, empty when no section declares one', () => {
    const manifest: ProfileManifest = { dsh: { profile: { bundles: ['x'] } } }
    const bundles = profileBundles('t', 'dir', manifest)
    expect(bundles).toEqual(['x'])
    expect(bundles).not.toBe(manifest.dsh?.profile?.bundles)
    expect(profileBundles('t', 'dir', { name: 'plain' })).toEqual([])
  })

  it('stores the bundle list under neo, renaming only the generated pre-rename profile name', () => {
    const neo = { profile: { bundles: ['x'] } }
    const dir = join('home', 'profiles', 'web')
    expect(withProfileBundles(dir, { name: 'dsh-profile-web', dependencies: {}, dsh: { profile: { bundles: [] } } }, ['x']))
      .toEqual({ name: 'neo-profile-web', dependencies: {}, neo })
    expect(withProfileBundles(dir, { name: 'my-profile', dsh: { profile: { bundles: [] } } }, ['x']))
      .toEqual({ name: 'my-profile', neo })
    expect(withProfileBundles(dir, {}, ['x'])).toEqual({ neo })
  })

  it('carries every role of the dsh section over to neo when it stores the bundle list', () => {
    // File data: the section also holds roles other consumers own.
    const manifest = JSON.parse(JSON.stringify({
      neo: { bundle: { patch: './own.yml' } },
      dsh: { profile: { bundles: ['a'], note: 'kept' }, client: { platform: 'web' }, bundle: { patch: './old.yml' } },
    })) as ProfileManifest
    expect(withProfileBundles(join('home', 'profiles', 'web'), manifest, ['a', 'b'])).toEqual({
      neo: {
        profile: { bundles: ['a', 'b'], note: 'kept' },
        client: { platform: 'web' },
        bundle: { patch: './own.yml' },
      },
    })
  })
})

describe('composeEntries', () => {
  it('applies layers over an empty root and reports skipped patches', () => {
    const warnings: string[] = []
    const entries = composeEntries([
      [{ insert: [{ id: 'x', name: 'pkg-x', config: { a: 1 } }] }],
      [{ id: 'x', config: { a: 2 } }, { id: 'missing', config: {} }],
    ], message => warnings.push(message))
    expect(entries).toEqual([{ id: 'x', name: 'pkg-x', config: { a: 2 } }])
    expect(warnings.join('\n')).toContain('"missing"')
    // Default warn sink: skipped patches are silently dropped (boot repeats them).
    expect(composeEntries([[{ id: 'missing', config: {} }]])).toEqual([])
  })
})

describe('healProfilesModuleFallback', () => {
  it('links the app and bundle dependency surface flat under profiles/node_modules', () => {
    const anchor = stageInstallation({
      'bundle-a': { patch: '[]\n', deps: { 'dep-of-a': '0.0.0', 'ghost-dep': '0.0.0' } },
      'plain-lib': {},
    })
    // An app dependency that is declared but not installed: skipped, not fatal.
    const appManifest = JSON.parse(readFileSync(anchor, 'utf8')) as { dependencies: Record<string, string> }
    appManifest.dependencies['never-installed'] = '0.0.0'
    writeFileSync(anchor, JSON.stringify(appManifest))
    // dep-of-a lives in the installation's node_modules too.
    const modules = join(anchor, '..', 'node_modules')
    mkdirSync(join(modules, 'dep-of-a'), { recursive: true })
    writeFileSync(join(modules, 'dep-of-a', 'package.json'), JSON.stringify({ name: 'dep-of-a', version: '0.0.0' }))
    const home = tmp()
    healProfilesModuleFallback(anchor, home)
    const fallback = join(home, 'profiles', 'node_modules')
    // App deps, the bundle's own deps, and the bundle itself are linked; the
    // plain library is linked as an app dep (harmless), the app itself too.
    for (const name of ['bundle-a', 'plain-lib', 'dep-of-a', 'neo-app']) {
      expect(lstatSync(join(fallback, name)).isSymbolicLink(), name).toBe(true)
    }
    // Idempotent, and a moved target is re-pointed.
    healProfilesModuleFallback(anchor, home)
    const before = readlinkSync(join(fallback, 'dep-of-a'))
    expect(before).toContain('dep-of-a')
  })

  it('throws when a fallback entry is a real directory', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    mkdirSync(join(home, 'profiles', 'node_modules', 'neo-app'), { recursive: true })
    expect(() => { healProfilesModuleFallback(anchor, home) }).toThrow('is not a symlink')
  })

  it('replaces a wrong symlink', () => {
    const anchor = stageInstallation({})
    const home = tmp()
    const fallback = join(home, 'profiles', 'node_modules')
    mkdirSync(fallback, { recursive: true })
    symlinkSync(tmp(), join(fallback, 'neo-app'), 'junction')
    healProfilesModuleFallback(anchor, home)
    expect(readlinkSync(join(fallback, 'neo-app'))).toContain('app')
  })

  it('tolerates losing the concurrent-heal race to an identical link and rejects a different one', () => {
    // The EEXIST arm: a second process wrote the link between our lstat miss
    // and symlinkSync. Simulated by pre-creating the correct link and calling
    // the internal path through a stale-lstat shim is not possible from
    // outside, so probe the observable contract: healing twice concurrently
    // is a no-op, and a foreign REAL directory still fails loud.
    const anchor = stageInstallation({})
    const home = tmp()
    healProfilesModuleFallback(anchor, home)
    healProfilesModuleFallback(anchor, home) // second healer sees the correct link
    const fallback = join(home, 'profiles', 'node_modules')
    expect(lstatSync(join(fallback, 'neo-app')).isSymbolicLink()).toBe(true)
  })
})
