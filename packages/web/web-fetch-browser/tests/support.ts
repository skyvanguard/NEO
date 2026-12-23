import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRenderService } from '../src/render-service.ts'
import type { RenderEvent, RenderServiceLimits } from '../src/render-service.ts'
import type { RenderedPage } from '../src/renderer.ts'

/** Unix domain sockets are what the render protocol runs on; Windows has none at a file path. */
export const HAS_UNIX_SOCKETS = process.platform !== 'win32'

/** A promise settled from outside. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve: (value: T) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

/** Wait until `condition` holds; fail the test when it never does. */
export async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 4_000) throw new Error('the condition never held')
    await sleep(5)
  }
}

/** A directory for one test's sockets, removed by the returned function. */
export function socketDirectory(): { path: string; remove: () => void } {
  const path = mkdtempSync(join(tmpdir(), 'neo-browser-'))
  return { path, remove: () => { rmSync(path, { recursive: true, force: true }) } }
}

/** Listen on a Unix socket; the returned function closes the server and its connections. */
export async function listenOn(server: Server, socketPath: string): Promise<() => Promise<void>> {
  await new Promise<void>((resolve) => { server.listen(socketPath, resolve) })
  return () => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  })
}

export const serviceLimits: RenderServiceLimits = { maxConcurrent: 2, maxWaiting: 4, maxRenderMs: 60_000, maxHtmlBytes: 5_000_000 }

export type RenderFunction = (url: string, timeoutMs: number, signal: AbortSignal) => Promise<RenderedPage>

/** The real render service over a renderer the test supplies: the fake render service of the provider's tests. */
export async function startService(
  socketPath: string,
  render: RenderFunction,
  limits: Partial<RenderServiceLimits> = {},
): Promise<{ events: RenderEvent[]; close: () => Promise<void> }> {
  const events: RenderEvent[] = []
  const server = createRenderService({ render, limits: { ...serviceLimits, ...limits }, onEvent: (event) => { events.push(event) } })
  return { events, close: await listenOn(server, socketPath) }
}

export interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

/** One HTTP exchange over a Unix socket. */
export function exchange(socketPath: string, method: string, path: string, body?: string | Buffer): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, method, path, agent: false }, (reply) => {
      const chunks: Buffer[] = []
      reply.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      reply.once('end', () => { resolve({ status: reply.statusCode as number, headers: reply.headers, body: Buffer.concat(chunks) }) })
      reply.once('error', reject)
    })
    request.once('error', reject)
    request.end(body)
  })
}
