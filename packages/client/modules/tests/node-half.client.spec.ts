/** Node-half composition diagnostics for package metadata and built client bundles. */

import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@neo/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { WebServer, WebRoute } from '@neo/host-webserver'
import { ClientModuleRegistry } from '../src/index.ts'

let root: string | undefined

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  root = undefined
})

/** Create a resolvable package whose client export points at the returned path. */
function writePackage(
  packageName: string,
  metadata: Record<string, unknown> = { neo: { client: { platform: 'web' } } },
): string {
  root ??= realpathSync(mkdtempSync(join(tmpdir(), 'neo-client-modules-')))
  const pkgRoot = join(root, 'node_modules', ...packageName.split('/'))
  const clientPath = join(pkgRoot, 'lib', 'client.js')
  mkdirSync(pkgRoot, { recursive: true })
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
    name: packageName,
    exports: {
      './client': './lib/client.js',
      './package.json': './package.json',
    },
    ...metadata,
  }))
  return clientPath
}

/** Construct the node-half service and capture its plugin-bundle route. */
function constructWithRoute(packageNames: string[]): { service: ClientModuleRegistry; route: WebRoute } {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root!).href + '/'
  ctx.provide('loader', {
    *entries() {
      for (const packageName of packageNames) {
        yield { options: { name: packageName }, fiber: {}, disabled: false }
      }
    },
  })
  let route: WebRoute | undefined
  const webServer: Pick<WebServer, 'port' | 'register' | 'tapIndex' | 'send'> = {
    port: 0,
    // The carriage itself (gzip) is the webserver's own suite; here the body goes out as given.
    send: async (_req, res, status, headers, body) => { res.writeHead(status, headers); res.end(body) },
    register: (candidate) => {
      if (candidate.path === '/plugins') route = candidate
      return () => {}
    },
    tapIndex: () => () => {},
  }
  ctx.provide('webServer', webServer as WebServer)
  const service = new ClientModuleRegistry(ctx)
  if (route === undefined) throw new Error('client bundle route was not registered')
  return { service, route }
}

/** The validator the bundle route gives a body: a weak ETag over the sha1-12 of its bytes. */
function validator(content: string): string {
  return `W/"${createHash('sha1').update(content).digest('hex').slice(0, 12)}"`
}

/** What the bundle route wrote for one request. */
interface RouteResponse {
  status: number
  headers: Record<string, string> | undefined
  body: string
}

/** Run one request through the captured bundle route and collect what it wrote. */
async function fetchRoute(route: WebRoute, url: string, method = 'GET'): Promise<RouteResponse> {
  const written: RouteResponse = { status: 0, headers: undefined, body: '' }
  const response = {
    writeHead(status: number, headers?: Record<string, string>) {
      written.status = status
      written.headers = headers
      return response
    },
    end(chunk?: Uint8Array) {
      written.body = chunk === undefined ? '' : Buffer.from(chunk).toString('utf8')
      return response
    },
  } as unknown as ServerResponse
  await route.handler({ method, url } as IncomingMessage, response)
  return written
}

/** Construct the node-half service over the enabled fixture entries. */
function construct(packageNames: string[]): ClientModuleRegistry {
  return constructWithRoute(packageNames).service
}

describe('client bundle activation', () => {
  it('allows sibling neo roles', () => {
    const currentName = '@fixture/current-client-field'
    const clientPath = writePackage(currentName, {
      neo: {
        bundle: { patch: './cordis.patch.yml' },
        client: { platform: 'web' },
        profile: { bundles: [] },
      },
    })
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    expect(construct([currentName]).graph().entries.map(entry => entry.id)).toEqual([currentName])
  })

  it('serves a package published with the pre-rename dsh.client section, preferring neo when both exist', () => {
    const legacyName = '@fixture/legacy-client-field'
    const legacyPath = writePackage(legacyName, { dsh: { client: { platform: 'web' } } })
    const shadowedName = '@fixture/shadowed-legacy-field'
    const shadowedPath = writePackage(shadowedName, {
      neo: { client: { platform: 'web' } },
      dsh: { client: { platform: 'tui' } },
    })
    for (const clientPath of [legacyPath, shadowedPath]) {
      mkdirSync(dirname(clientPath), { recursive: true })
      writeFileSync(clientPath, 'module.exports = {}\n')
    }
    expect(construct([legacyName, shadowedName]).graph().entries.map(entry => entry.id))
      .toEqual([legacyName, shadowedName])
  })

  it('reads dsh.client when the neo section is null, empty or declares only other roles', () => {
    const client = { platform: 'web' }
    const names = Object.entries({
      'null-section': { neo: null, dsh: { client } },
      'empty-section': { neo: {}, dsh: { client } },
      'other-role': { neo: { bundle: { patch: './cordis.patch.yml' } }, dsh: { client } },
      'null-role': { neo: { client: null }, dsh: { client } },
    }).map(([shape, metadata]) => {
      const packageName = `@fixture/mixed-${shape}`
      const clientPath = writePackage(packageName, metadata)
      mkdirSync(dirname(clientPath), { recursive: true })
      writeFileSync(clientPath, 'module.exports = {}\n')
      return packageName
    })
    expect(construct(names).graph().entries.map(entry => entry.id)).toEqual(names)
  })

  it('leaves a package out of the roster when neither section declares a client', () => {
    const packageName = '@fixture/no-client'
    writePackage(packageName, {
      neo: { bundle: { patch: './cordis.patch.yml' } },
      dsh: { profile: { bundles: [] } },
    })
    expect(construct([packageName]).graph().entries).toEqual([])
  })

  it('still reports a null client declaration with nothing behind it', () => {
    const packageName = '@fixture/null-client'
    writePackage(packageName, { neo: { client: null }, dsh: {} })
    expect(() => construct([packageName])).toThrow(`${packageName} has a non-object neo.client declaration`)
  })

  it('names the section a malformed client declaration came from', () => {
    const legacyName = '@fixture/legacy-malformed'
    writePackage(legacyName, { dsh: { client: { platform: 7 } } })
    expect(() => construct([legacyName])).toThrow(`${legacyName} dsh.client.platform must be a string`)
    const currentName = '@fixture/current-malformed'
    writePackage(currentName, { neo: { client: 'web' } })
    expect(() => construct([currentName])).toThrow(`${currentName} has a non-object neo.client declaration`)
  })

  it('groups missing bundles under one source-build instruction with a package/path list', () => {
    const firstName = '@fixture/missing-first'
    const secondName = '@fixture/missing-second'
    const firstPath = writePackage(firstName)
    const secondPath = writePackage(secondName)
    expect(() => construct([firstName, secondName])).toThrow([
      'client-modules: 2 client packages failed to compose:',
      '  client bundles not found; run `pnpm run build` before launch:',
      `    - package: ${firstName}`,
      `      path: ${firstPath}`,
      `    - package: ${secondName}`,
      `      path: ${secondPath}`,
    ].join('\n'))
  })

  it('does not report other bundle read failures as missing builds', () => {
    const packageName = '@fixture/unreadable-client'
    const clientPath = writePackage(packageName)
    mkdirSync(clientPath, { recursive: true })
    let thrown: unknown
    try {
      construct([packageName])
    } catch (error) {
      thrown = error
    }
    expect(String(thrown)).toContain('client-modules: 1 client package failed to compose:')
    expect(String(thrown)).toContain('  other failures:')
    expect(String(thrown)).toContain('EISDIR')
    expect(String(thrown)).not.toContain('pnpm run build')
  })

  it('serves the source map beside a registered client bundle', async () => {
    const packageName = '@fixture/source-map'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    const map = '{"version":3,"sources":["src/client/index.tsx"]}\n'
    writeFileSync(`${clientPath}.map`, map)
    const { route } = constructWithRoute([packageName])

    expect(await fetchRoute(route, `/plugins/${packageName}/client.js.map`)).toEqual({
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
        'etag': validator(map),
      },
      body: map,
    })
  })

  it('names each bundle by the hash of the bytes it sends, and never pins it to its URL', async () => {
    const packageName = '@fixture/validated'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    const first = 'module.exports = { build: 1 }\n'
    writeFileSync(clientPath, first)
    const { route } = constructWithRoute([packageName])
    // The URL the boot graph mints carries the rev the row was built with.
    const minted = `/plugins/${packageName}/client.js?rev=${validator(first).slice(3, -1)}`

    expect(await fetchRoute(route, minted)).toEqual({
      status: 200,
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'etag': validator(first) },
      body: first,
    })

    // A rebuild lands on disk. Hot reload asks again for the URL it already
    // loaded, old rev and all: it must get the new bytes, under a validator
    // that no longer matches the copy the browser holds.
    const second = 'module.exports = { build: 2 }\n'
    writeFileSync(clientPath, second)
    expect(await fetchRoute(route, minted)).toEqual({
      status: 200,
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'etag': validator(second) },
      body: second,
    })
    expect(validator(second)).not.toBe(validator(first))
  })

  it('answers 404 for an unknown bundle or a registered one that cannot be read, and 405 off GET/HEAD', async () => {
    const packageName = '@fixture/vanishing'
    const clientPath = writePackage(packageName)
    mkdirSync(dirname(clientPath), { recursive: true })
    writeFileSync(clientPath, 'module.exports = {}\n')
    const { route } = constructWithRoute([packageName])

    expect((await fetchRoute(route, '/plugins/@fixture/unknown/client.js')).status).toBe(404)
    expect((await fetchRoute(route, `/plugins/${packageName}/client.js`, 'POST')).status).toBe(405)
    rmSync(clientPath)
    expect((await fetchRoute(route, `/plugins/${packageName}/client.js`)).status).toBe(404)
  })
})
