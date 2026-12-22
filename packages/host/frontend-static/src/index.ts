/**
 * @neo/host-frontend-static — SPA dist server over the webserver
 * fallback seat: serves the built frontend directory with the semantics the
 * Web shell locked at step1 — traversal outside the dist root is 403, any
 * miss falls back to index.html with HTTP 200 (SPA routing), unknown
 * extensions ship as octet-stream, non-GET/HEAD is 405. Every index response
 * runs through the webserver's registered index taps (boot-manifest
 * injection). Bodies leave through the webserver's `send`, so the text
 * assets go out gzip-coded to a request that admits it. The dist location is workspace knowledge of the composing
 * application, so `distIndex` is typically supplied through a `!!js`
 * expression, never hardcoded by a deployment.
 * @module @neo/host-frontend-static
 */

import { readFile } from 'node:fs/promises'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import type { Context } from '@neo/cordis'
import z from '@neo/schemastery'
import type {} from '@neo/host-webserver'

/** Stable Cordis plugin name. */
export const name = 'frontend-static'

/** Service required before the fallback seat can be claimed. */
export const inject = ['webServer']

/** Plugin config: the dist anchor. */
export interface Config {
  /** Absolute path of index.html inside the dist root. */
  distIndex: string
}

export const Config: z<Config> = z.object({
  distIndex: z.string().required(),
})

const HTML = 'text/html; charset=utf-8'

const MIME: Record<string, string> = {
  '.html': HTML,
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
}

/**
 * Cache-Control for one static asset. Vite's content-hashed bundles
 * (`/assets/name-<hash>.ext`) are immutable and cached for a year; everything
 * else revalidates (`no-cache`) so a redeploy is picked up on the next request
 * instead of serving a stale reference. index.html is handled separately (also
 * no-cache) so its freshly injected asset URLs always win over a cached copy.
 * @param pathname - decoded URL pathname of the request.
 * @returns the Cache-Control header value.
 */
function cacheControlFor(pathname: string): string {
  return /^\/assets\/.+-[\w-]{8,}\.\w+$/.test(pathname)
    ? 'public, max-age=31536000, immutable'
    : 'no-cache'
}

/**
 * Writes one complete response for the request in hand — the webserver's
 * `send` bound to that request and its response.
 */
export type Respond = (status: number, headers: Readonly<Record<string, string>>, body: Buffer) => Promise<void>

const NO_BODY = Buffer.alloc(0)

/**
 * Serve one GET/HEAD static request from the dist root.
 * @param pathname - decoded URL pathname of the request.
 * @param respond - writes the response (status, headers, complete body).
 * @param distRoot - absolute dist root directory (resolved by the caller).
 * @param distIndex - absolute path of index.html inside distRoot.
 * @param renderIndex - produces the index.html body (index-tap injection) for
 * `/` and every SPA fallback.
 */
export async function serveStatic(
  pathname: string, respond: Respond, distRoot: string, distIndex: string,
  renderIndex: () => Promise<string>,
): Promise<void> {
  const target = resolve(normalize(join(distRoot, pathname)))
  // Traversal rejection: the target must be distRoot itself (`/`) or stay under
  // it. `sep`, not '/': resolve() emits backslash paths on Windows, where a '/'
  // suffix would reject every legitimate subpath as traversal.
  if (target !== distRoot && !target.startsWith(distRoot + sep)) {
    await respond(403, {}, NO_BODY)
    return
  }
  const serveIndex = async (): Promise<void> => {
    await respond(200, { 'content-type': HTML, 'cache-control': 'no-cache' }, Buffer.from(await renderIndex()))
  }
  if (target === distRoot || target === distIndex) {
    await serveIndex()
    return
  }
  let body: Buffer
  try {
    body = await readFile(target)
  } catch {
    // Miss (ENOENT/EISDIR) falls back to index.html with 200 (SPA routing).
    await serveIndex()
    return
  }
  await respond(200, {
    'content-type': MIME[extname(target)] ?? 'application/octet-stream',
    'cache-control': cacheControlFor(pathname),
  }, body)
}

/**
 * Claim the webserver fallback seat and serve the dist.
 * @param ctx - plugin context carrying the webServer service.
 * @param config - validated {@link Config}.
 */
export function apply(ctx: Context, config: Config): void {
  const distIndex = config.distIndex
  const distRoot = dirname(distIndex)
  const renderIndex = async (): Promise<string> =>
    ctx.webServer.applyIndexTaps(await readFile(distIndex, 'utf8'))
  ctx.effect(() => ctx.webServer.registerFallback(async (req, res) => {
    // Non-GET/HEAD without a matching named route is 405 (fallback-only
    // semantics: named routes own their method handling).
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    /* v8 ignore next -- node:http always sets url on server requests */
    const rawPath = new URL(req.url ?? '/', 'http://x').pathname
    await serveStatic(
      decodeURIComponent(rawPath),
      (status, headers, body) => ctx.webServer.send(req, res, status, headers, body),
      distRoot, distIndex, renderIndex,
    )
  }), 'frontend-static: fallback seat')
}
