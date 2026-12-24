/**
 * REAL-composition coverage: a test-only cordis.yml booted through the
 * vendored Loader mounts the webserver and frontend-static rows, and every
 * assertion observes the served HTTP surface — asset serving, MIME fallback,
 * SPA index fallback with index taps, traversal rejection, 405 on non-GET/
 * HEAD, and seat release on fiber disposal (HMR safety).
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@neo/cordis'
import Loader from '@neo/cordis-plugin-loader'
import Include from '@neo/cordis-plugin-include'
import HttpServer from '@neo/host-webserver'
import * as FrontendStatic from '../src/index.ts'

let root: string | undefined
let context: Context | undefined

/** A bundle large enough to be worth coding, and a binary of the same size that is not. */
const LARGE_SCRIPT = 'export const value = 1\n'.repeat(200)
const LARGE_BINARY = Buffer.alloc(LARGE_SCRIPT.length, 7)

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Write a dist fixture and a two-row cordis.yml, then boot it through the real Loader. */
async function loadComposition(): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'neo-frontend-static-'))
  const dist = join(root, 'dist')
  await mkdir(dist)
  const distIndex = join(dist, 'index.html')
  await writeFile(distIndex, '<head></head><body>shell</body>')
  await writeFile(join(dist, 'app.js'), 'export {}')
  await writeFile(join(dist, 'blob.bin'), 'BLOB')
  await writeFile(join(dist, 'manifest.webmanifest'), '{}')
  await mkdir(join(dist, 'assets'))
  await writeFile(join(dist, 'assets', 'index-B4dC0ffe.js'), 'export const hashed = true')
  await writeFile(join(dist, 'assets', 'vendor-A1b2C3d4.js'), LARGE_SCRIPT)
  await writeFile(join(dist, 'assets', 'photo-A1b2C3d4.bin'), LARGE_BINARY)
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@neo/host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    '- id: frontend',
    "  name: '@neo/host-frontend-static'",
    '  config:',
    `    distIndex: '${distIndex}'`,
    '',
  ].join('\n'))

  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@neo/host-webserver', HttpServer],
    ['@neo/host-frontend-static', FrontendStatic],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return context
}

/** GET (by default) one path against the running server; returns status, content-type, cache-control, and a body prefix. */
async function request(
  port: number, path: string, init?: RequestInit,
): Promise<{ status: number; type: string | null; cache: string | null; body: string }> {
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, init)
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    cache: response.headers.get('cache-control'),
    body: (await response.text()).slice(0, 80),
  }
}

describe('real Loader composition', () => {
  it('serves the dist with SPA fallback, taps, traversal rejection, and method gating', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const unloaded = [...loaded.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])
    const server = loaded.webServer
    const port = server.port

    // Real assets with their MIME types; a live rebuild is served on the next read.
    expect(await request(port, '/app.js')).toMatchObject({ status: 200, type: 'text/javascript; charset=utf-8', body: 'export {}' })
    expect(await request(port, '/manifest.webmanifest')).toMatchObject({
      status: 200,
      type: 'application/manifest+json',
      body: '{}',
    })
    await writeFile(join(root!, 'dist', 'app.js'), 'export const rebuilt = true')
    expect(await request(port, '/app.js')).toMatchObject({ status: 200, body: 'export const rebuilt = true' })

    // Unknown extension ships as octet-stream.
    expect(await request(port, '/blob.bin')).toMatchObject({ status: 200, type: 'application/octet-stream', body: 'BLOB' })

    // `/`, the index path, and any miss all render index.html (SPA routing)
    // through the registered index taps.
    const untap = server.tapIndex(html => html.replace('<head>', '<head><script>window.__T__=1</script>'))
    for (const path of ['/', '/index.html', '/no/such/route']) {
      const got = await request(port, path)
      expect(got.status).toBe(200)
      expect(got.body).toContain('__T__')
      expect(got.body).toContain('shell')
    }
    untap()
    expect((await request(port, '/')).body).not.toContain('__T__')

    // Traversal outside the dist root is 403; non-GET/HEAD is 405.
    expect((await request(port, '/..%2f..%2fetc%2fpasswd')).status).toBe(403)
    expect((await request(port, '/nowhere', { method: 'POST' })).status).toBe(405)

    // HMR safety: disposing the frontend row releases the fallback seat (the
    // unclaimed webserver answers 404) and the seat is claimable again.
    const frontendEntry = [...loaded.loader.entries()].find(e => e.options.id === 'frontend')
    expect(frontendEntry).toBeDefined()
    await frontendEntry!.fiber?.dispose()
    expect((await request(port, '/no/such/route')).status).toBe(404)
    expect(() => server.registerFallback(() => {})).not.toThrow()
  })

  it('caches content-hashed bundles for a year and makes everything else revalidate', { timeout: 60_000 }, async () => {
    const port = (await loadComposition()).webServer.port

    expect(await request(port, '/assets/index-B4dC0ffe.js')).toMatchObject({
      status: 200,
      cache: 'public, max-age=31536000, immutable',
      body: 'export const hashed = true',
    })
    // An unhashed asset and the SPA index would go stale across a redeploy.
    expect(await request(port, '/app.js')).toMatchObject({ status: 200, cache: 'no-cache' })
    expect(await request(port, '/')).toMatchObject({ status: 200, cache: 'no-cache' })
  })
})

/**
 * One raw GET. node:http adds no Accept-Encoding of its own and decodes
 * nothing, so the test sees the bytes and headers the server actually sent.
 */
function wire(port: number, path: string, acceptEncoding?: string): Promise<{ headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    get({
      host: '127.0.0.1', port, path,
      headers: acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding },
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.on('end', () => { resolve({ headers: response.headers, body: Buffer.concat(chunks) }) })
    }).on('error', reject)
  })
}

describe('compressed carriage', () => {
  it('sends the text assets gzip-coded to a request that admits it, and the same bytes otherwise', { timeout: 60_000 }, async () => {
    const server = (await loadComposition()).webServer
    const port = server.port

    const coded = await wire(port, '/assets/vendor-A1b2C3d4.js', 'gzip, deflate, br')
    expect(coded.headers['content-encoding']).toBe('gzip')
    expect(coded.headers.vary).toBe('accept-encoding')
    // Coding changes the carriage, not the caching contract.
    expect(coded.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(coded.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(coded.body.byteLength).toBeLessThan(LARGE_SCRIPT.length / 2)
    expect(gunzipSync(coded.body).toString()).toBe(LARGE_SCRIPT)

    const plain = await wire(port, '/assets/vendor-A1b2C3d4.js')
    expect(plain.headers['content-encoding']).toBeUndefined()
    expect(plain.body.toString()).toBe(LARGE_SCRIPT)

    // A binary of the same size is not text: it goes out untouched.
    const binary = await wire(port, '/assets/photo-A1b2C3d4.bin', 'gzip')
    expect(binary.headers['content-encoding']).toBeUndefined()
    expect(binary.body.equals(LARGE_BINARY)).toBe(true)

    // The index is coded once the taps have made it large enough to gain —
    // the boot manifest is the bulk of the real one — and still revalidates.
    const small = await wire(port, '/', 'gzip')
    expect(small.headers['content-encoding']).toBeUndefined()
    const manifest = `<script>window.__BOOT__=${JSON.stringify(Array.from({ length: 80 }, (_, index) => `/plugins/p${String(index)}/client.js`))}</script>`
    server.tapIndex(html => html.replace('<head>', `<head>${manifest}`))
    for (const path of ['/', '/some/spa/route']) {
      const index = await wire(port, path, 'gzip')
      expect(index.headers['content-encoding'], path).toBe('gzip')
      expect(index.headers['cache-control'], path).toBe('no-cache')
      expect(gunzipSync(index.body).toString(), path).toContain('__BOOT__')
    }
  })
})
