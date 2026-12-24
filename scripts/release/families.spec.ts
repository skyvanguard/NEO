/** Release family discovery, publish order, tag naming, and the bump judgements. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { releaseFamily, type ReleaseMember } from './families.ts'
import { compareVersions, lastTaggedVersion, newestTaggedVersion, nextVendorVersion, reachesPayload } from './bump.ts'
import { capture } from './process.ts'

/**
 * A release member standing in for a manifest on disk.
 * @param directory - repository-relative package directory.
 * @param name - package name.
 * @param manifest - manifest fields the subject reads.
 * @returns The member.
 */
function member(directory: string, name: string, manifest: Record<string, unknown> = {}): ReleaseMember {
  return { directory, name, version: '0.0.1', manifest }
}

describe('release families', () => {
  it('names one tag for the whole neo family and one per vendored package', () => {
    const neo = releaseFamily('neo')
    const vendor = releaseFamily('vendor')
    const cli = member('apps/cli', '@neo/cli')
    const cordis = { ...member('vendor/cordis', '@neo/cordis'), version: '4.0.1' }

    expect(neo.tagFor(cli)).toBe('neo-v0.0.1')
    expect(vendor.tagFor(cordis)).toBe('vendor-cordis-v4.0.1')
    // The prefix is constructed, not recovered from a tag: a version with a
    // hyphen would defeat any suffix-stripping.
    expect(vendor.tagPrefixFor({ ...cordis, version: '4.0.0-rc.7' })).toBe('vendor-cordis-v')
    expect(vendor.tagFor({ ...cordis, version: '4.0.0-rc.7' })).toBe('vendor-cordis-v4.0.0-rc.7')
  })

  it('reads the tags the neo family wrote as dsh-v and writes none under that prefix', () => {
    const neo = releaseFamily('neo')
    const vendor = releaseFamily('vendor')
    const cli = member('apps/cli', '@neo/cli')
    const cordis = member('vendor/cordis', '@neo/cordis')

    expect(neo.tagPrefixFor(cli)).toBe('neo-v')
    expect(neo.tagPrefixesFor(cli)).toEqual(['neo-v', 'dsh-v'])
    expect(vendor.tagPrefixesFor(cordis)).toEqual(['vendor-cordis-v'])
    // Tags written as dsh-v are never rewritten: with only those present, the
    // family's last tagged version is still the newest of them.
    expect(newestTaggedVersion(['dsh-v0.3.0-rc.3', 'dsh-v0.3.0-rc.4'], neo.tagPrefixesFor(cli))).toBe('0.3.0-rc.4')
    expect(newestTaggedVersion(['dsh-v0.3.0-rc.4', 'neo-v0.3.0'], neo.tagPrefixesFor(cli))).toBe('0.3.0')
    expect(newestTaggedVersion(['neo-v0.3.1', 'dsh-v0.4.0-rc.1'], neo.tagPrefixesFor(cli))).toBe('0.4.0-rc.1')
    expect(newestTaggedVersion(['vendor-cordis-v4.0.1'], neo.tagPrefixesFor(cli))).toBeUndefined()
    expect(newestTaggedVersion(['dsh-v0.3.0', 'vendor-cordis-v4.0.1'], vendor.tagPrefixesFor(cordis))).toBe('4.0.1')
  })

  it('rejects a family whose members disagree on the shared version', () => {
    const neo = releaseFamily('neo')
    const members = [member('apps/cli', '@neo/cli'), { ...member('apps/web', '@neo/web-frontend'), version: '0.0.2' }]

    expect(() => { neo.verifyVersions(members) }).toThrow(/must share one version/)
    expect(() => { neo.verifyVersions([members[0]!]) }).not.toThrow()
  })

  it('accepts independent vendored versions and rejects an unpublishable one', () => {
    const vendor = releaseFamily('vendor')
    const members = [
      { ...member('vendor/cordis', '@neo/cordis'), version: '4.0.1' },
      { ...member('vendor/cosmokit', '@neo/cosmokit'), version: '1.8.2' },
    ]

    expect(() => { vendor.verifyVersions(members) }).not.toThrow()
    expect(() => { vendor.verifyVersions([{ ...members[0]!, version: 'latest' }]) }).toThrow(/unpublishable version/)
  })

  it('publishes a dependency before its consumer, and orders ties by name', () => {
    const neo = releaseFamily('neo')
    const members = [
      member('packages/a/consumer', '@neo/consumer', { dependencies: { '@neo/library': 'workspace:^' } }),
      member('packages/a/library', '@neo/library'),
      member('packages/a/zebra', '@neo/zebra'),
    ]

    expect(neo.publishOrder(members).map(entry => entry.name)).toEqual([
      '@neo/library',
      '@neo/consumer',
      '@neo/zebra',
    ])
  })

  it('reports a runtime dependency cycle instead of emitting an arbitrary order', () => {
    const neo = releaseFamily('neo')
    const members = [
      member('packages/a/left', '@neo/left', { dependencies: { '@neo/right': 'workspace:^' } }),
      member('packages/a/right', '@neo/right', { dependencies: { '@neo/left': 'workspace:^' } }),
    ]

    expect(() => { neo.publishOrder(members) }).toThrow(/dependency cycle/)
  })

  it('applies the harness payload policy to neo and keeps upstream payloads for vendored packages', () => {
    const neo = releaseFamily('neo')
    const vendor = releaseFamily('vendor')
    const harness = member('packages/a/library', '@neo/library')
    const vendored = member('vendor/cordis', '@neo/cordis')

    expect(() => { neo.validatePayload(harness, ['package/lib/index.js', 'package/src/index.ts']) })
      .toThrow(/publishes source file/)
    expect(() => { vendor.validatePayload(vendored, ['package/lib/index.js', 'package/src/index.ts']) }).not.toThrow()
    expect(() => { vendor.validatePayload(vendored, []) }).toThrow(/empty tarball/)
  })

  it('drives the installed entry only for the family that publishes one', () => {
    expect(releaseFamily('neo').installedEntry).toEqual({ packageName: '@neo/cli', binPath: 'lib/bin.js' })
    expect(releaseFamily('vendor').installedEntry).toBeUndefined()
  })

  it('rejects an unknown family identifier', () => {
    expect(() => { releaseFamily('native') }).toThrow(/unknown release family/)
  })
})

describe('last tagged version', () => {
  const roots: string[] = []

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  /**
   * A repository whose single commit carries the given tags.
   * @param tags - tag names to create.
   * @returns The repository root.
   */
  function taggedRepository(tags: readonly string[]): string {
    const root = mkdtempSync(join(tmpdir(), 'neo-release-tags-'))
    roots.push(root)
    const git = (...args: string[]): string => capture('git', [
      '-c', 'user.name=Release Tests',
      '-c', 'user.email=release-tests@example.com',
      '-c', 'commit.gpgsign=false',
      '-c', 'tag.gpgsign=false',
      '-c', `core.hooksPath=${join(root, 'no-hooks')}`,
      ...args,
    ], { cwd: root })
    git('init', '--initial-branch=master')
    git('commit', '--allow-empty', '-m', 'initial')
    for (const tag of tags) git('tag', tag)
    return root
  }

  it('finds the neo family version among tags written as dsh-v', () => {
    const neo = releaseFamily('neo')
    const vendor = releaseFamily('vendor')
    const cli = member('apps/cli', '@neo/cli')
    const cordis = member('vendor/cordis', '@neo/cordis')
    const cwd = taggedRepository(['dsh-v0.3.0-rc.3', 'dsh-v0.3.0-rc.4', 'vendor-cordis-v4.0.1'])

    expect(lastTaggedVersion(neo, cli, { cwd })).toBe('0.3.0-rc.4')
    expect(lastTaggedVersion(vendor, cordis, { cwd })).toBe('4.0.1')
  })

  it('ranks a neo-v tag against the dsh-v ones by version', () => {
    const neo = releaseFamily('neo')
    const cli = member('apps/cli', '@neo/cli')

    expect(lastTaggedVersion(neo, cli, { cwd: taggedRepository(['dsh-v0.3.0-rc.4', 'neo-v0.3.0']) })).toBe('0.3.0')
    expect(lastTaggedVersion(neo, cli, { cwd: taggedRepository(['dsh-v0.4.0', 'neo-v0.3.0']) })).toBe('0.4.0')
  })

  it('reports no version for a member without a release tag', () => {
    const cwd = taggedRepository(['vendor-cordis-v4.0.1'])

    expect(lastTaggedVersion(releaseFamily('neo'), member('apps/cli', '@neo/cli'), { cwd })).toBeUndefined()
  })
})

describe('vendored version baseline', () => {
  it('drops an upstream prerelease segment and increments the patch', () => {
    expect(nextVendorVersion('4.0.0-rc.7', undefined)).toBe('4.0.1')
    expect(nextVendorVersion('1.0.0-rc.5', undefined)).toBe('1.0.1')
    expect(nextVendorVersion('1.8.1', undefined)).toBe('1.8.2')
  })

  it('increments from the last published version when a re-sync restored a lower one', () => {
    // Upstream moved rc.7 -> rc.8 after this repository published 4.0.1;
    // incrementing the manifest alone would name 4.0.1 a second time.
    expect(nextVendorVersion('4.0.0-rc.8', '4.0.1')).toBe('4.0.2')
    expect(nextVendorVersion('4.1.0', '4.0.1')).toBe('4.1.1')
  })

  it('appends a rehearsal prerelease without consuming its release numbers', () => {
    // A rehearsal burns 4.0.1-rc.1 and leaves 4.0.1 free, so the stable release
    // that follows takes those same numbers instead of skipping to 4.0.2.
    expect(nextVendorVersion('4.0.0-rc.7', undefined, 'rc.1')).toBe('4.0.1-rc.1')
    expect(nextVendorVersion('4.0.0-rc.7', '4.0.1-rc.1', 'rc.2')).toBe('4.0.1-rc.2')
    expect(nextVendorVersion('4.0.0-rc.7', '4.0.1-rc.1')).toBe('4.0.1')
    expect(nextVendorVersion('4.0.0-rc.7', '4.0.1')).toBe('4.0.2')
  })
})

describe('version precedence', () => {
  it('ranks a release above the prerelease it follows', () => {
    // git --sort=v:refname disagrees, placing 4.0.1-rc.1 above 4.0.1, which is
    // why the newest published version is chosen here rather than by git.
    expect(compareVersions('4.0.1', '4.0.1-rc.1')).toBeGreaterThan(0)
    expect(compareVersions('4.0.1-rc.1', '4.0.1')).toBeLessThan(0)
  })

  it('compares numeric prerelease fields numerically', () => {
    expect(compareVersions('4.0.1-rc.10', '4.0.1-rc.1')).toBeGreaterThan(0)
    expect(compareVersions('4.0.1-rc.2', '4.0.1-rc.10')).toBeLessThan(0)
  })

  it('ranks a numeric field below an alphanumeric one, and a shorter list below a longer', () => {
    expect(compareVersions('4.0.1-1', '4.0.1-alpha')).toBeLessThan(0)
    expect(compareVersions('4.0.1-rc', '4.0.1-rc.1')).toBeLessThan(0)
    expect(compareVersions('4.0.2', '4.0.1')).toBeGreaterThan(0)
    expect(compareVersions('4.0.1-rc.1', '4.0.1-rc.1')).toBe(0)
  })
})

describe('payload change judgement', () => {
  const sourceShipping = member('vendor/cosmokit', '@neo/cosmokit', {
    files: ['lib/index.js', 'lib/types/**/*.d.ts', 'src'],
  })
  const buildOutputOnly = member('vendor/cordis', '@neo/cordis', {
    files: ['lib/index.js', 'lib/types/**/*.d.ts', 'bin.js'],
  })

  it('counts the manifest and the files npm always publishes', () => {
    expect(reachesPayload(sourceShipping, 'vendor/cosmokit/package.json')).toBe(true)
    expect(reachesPayload(sourceShipping, 'vendor/cosmokit/README.md')).toBe(true)
    expect(reachesPayload(sourceShipping, 'vendor/cosmokit/src/index.ts')).toBe(true)
  })

  it('counts build inputs for a package whose payload is build output', () => {
    // cordis publishes lib/ only, and lib/ is not tracked: without this, a real
    // source change reads as "nothing changed" and the next publish fails on a
    // version whose bytes moved.
    expect(reachesPayload(buildOutputOnly, 'vendor/cordis/src/context.ts')).toBe(true)
    expect(reachesPayload(buildOutputOnly, 'vendor/cordis/tsconfig.json')).toBe(true)
  })

  it('ignores paths no tarball carries', () => {
    expect(reachesPayload(sourceShipping, 'vendor/cosmokit/tests/unit.spec.ts')).toBe(false)
    expect(reachesPayload(sourceShipping, 'vendor/cosmokit/CHANGELOG.md')).toBe(false)
    // The README pattern is deliberately loose: over-reporting a change costs one
    // unnecessary patch bump, while under-reporting fails the next publish on a
    // version whose bytes moved.
    expect(reachesPayload(sourceShipping, 'vendor/cosmokit/README.i18n.yaml')).toBe(true)
    expect(reachesPayload(member('packages/a/library', '@neo/library', { files: ['lib/index.js'] }),
      'packages/a/library/tests/library.spec.ts')).toBe(false)
  })
})
