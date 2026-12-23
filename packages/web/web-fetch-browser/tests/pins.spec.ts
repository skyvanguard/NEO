// The browser driver and the browser build must be of one Playwright release: a driver of another
// release looks for a browser build the image does not carry. Four places name that release (this
// package's manifest, the manifest and lockfile the render image installs from, and the tag of its
// base image), and the seccomp profile is that release's too. These tests fail when one is changed
// alone, and when a base image loses its digest.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

function text(relative: string): string {
  return readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8')
}

function json(relative: string): unknown {
  return JSON.parse(text(relative))
}

interface Manifest {
  devDependencies?: Record<string, string>
  dependencies?: Record<string, string>
}

interface Lockfile {
  packages: Record<string, { version?: string; integrity?: string; dependencies?: Record<string, string> }>
}

const EXACT_VERSION = /^\d+\.\d+\.\d+$/
const DIGEST = /@sha256:[0-9a-f]{64}$/

function baseImage(dockerfile: string): string {
  const argument = /^ARG [A-Z_]+=(\S+)$/m.exec(text(dockerfile))
  return (argument as RegExpExecArray)[1] as string
}

describe('pinned versions of the render image', () => {
  const version = (json('package.json') as Manifest).devDependencies?.['playwright-core'] as string

  it('pins the driver this package is tested against to an exact version', () => {
    expect(version).toMatch(EXACT_VERSION)
  })

  it('installs the same driver version in the render image', () => {
    expect((json('docker/render-package.json') as Manifest).dependencies).toEqual({ 'playwright-core': version })
  })

  it('locks that version with an integrity hash and nothing else beside it', () => {
    const lock = json('docker/render-package-lock.json') as Lockfile
    expect(Object.keys(lock.packages).sort()).toEqual(['', 'node_modules/playwright-core'])
    expect(lock.packages['']?.dependencies).toEqual({ 'playwright-core': version })
    expect(lock.packages['node_modules/playwright-core']?.version).toBe(version)
    expect(lock.packages['node_modules/playwright-core']?.integrity).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/)
  })

  it('builds on the Playwright image of the same release, by digest', () => {
    const image = baseImage('docker/render.Dockerfile')
    expect(image.startsWith(`mcr.microsoft.com/playwright:v${version}-noble@sha256:`)).toBe(true)
    expect(image).toMatch(DIGEST)
  })

  it('builds the proxy on a Node image named by digest', () => {
    const image = baseImage('docker/proxy.Dockerfile')
    expect(image.startsWith('node:')).toBe(true)
    expect(image).toMatch(DIGEST)
  })
})

describe('the seccomp profile of the render container', () => {
  interface Rule {
    names: string[]
    action: string
    args?: unknown[]
    includes?: { caps?: string[]; arches?: string[] }
  }
  const profile = json('docker/seccomp-chromium.json') as { defaultAction: string; syscalls: Rule[] }

  /** Whether the rule applies to every process: no argument test, no capability or architecture required. */
  function isUnconditional(rule: Rule): boolean {
    return (rule.args ?? []).length === 0 && rule.includes?.caps === undefined && rule.includes?.arches === undefined
  }

  it('denies by default', () => {
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO')
  })

  it('opens chroot to a process without capabilities, in the one rule added to the profile of Playwright', () => {
    const added = profile.syscalls[0] as Rule
    expect(added.names).toEqual(['chroot'])
    expect(added.action).toBe('SCMP_ACT_ALLOW')
    expect(isUnconditional(added)).toBe(true)
  })

  it('allows the namespace calls the sandbox of Chromium is built from, to a process without capabilities', () => {
    const allowed = new Set(profile.syscalls.filter(rule => rule.action === 'SCMP_ACT_ALLOW' && isUnconditional(rule)).flatMap(rule => rule.names))
    for (const name of ['clone', 'unshare', 'setns', 'chroot']) expect(allowed.has(name)).toBe(true)
  })
})
