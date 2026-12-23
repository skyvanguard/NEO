/**
 * The provider's side of the render protocol: one HTTP request over the render service's Unix
 * domain socket, read within a byte cap. Everything the service sends is outside data: the
 * reply's headers are validated, its HTML is bounded, and the text of a failure is reduced to one
 * short line before it is quoted.
 *
 * @module @neo/web-fetch-browser/render-client
 */

import { request as httpRequest } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { WebError } from '@neo/web'
import { HEADER_STATUS, HEADER_TRUNCATED, HEADER_URL, MAX_FAILURE_BYTES, RENDER_PATH } from './render-protocol.ts'
import type { RenderRequest } from './render-protocol.ts'

/** A page as the render service returned it. */
export interface RenderOutcome {
  /** The URL the page ended on, as the service reports it; not yet validated as a URL. */
  readonly url: string
  /** The HTTP status of the page's main document. */
  readonly statusCode: number
  /** The document as HTML. */
  readonly html: string
  /** True when the HTML was cut, by the service's cap or by this client's. */
  readonly truncated: boolean
}

/** Most characters of a service message quoted in an error. */
const MAX_QUOTED_CHARS = 300

/** Reduce text the service sent to one line of bounded length. */
function quoted(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > MAX_QUOTED_CHARS ? `${line.slice(0, MAX_QUOTED_CHARS)}...` : line
}

/** Send the request and resolve with the reply once its headers arrive. */
function send(socketPath: string, order: RenderRequest, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const body = JSON.stringify(order)
    const request = httpRequest({
      socketPath,
      path: RENDER_PATH,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      signal,
    }, resolve)
    request.on('error', reject)
    // A request that ends with neither a reply nor an error, as one answered with a protocol
    // switch does, must not leave the caller waiting. After a reply this changes nothing.
    request.once('close', () => { reject(new WebError('the browser render service closed the connection without a reply', 'WEB_PROVIDER_ERROR')) })
    request.end(body)
  })
}

/** Read a reply's body up to `maxBytes`; a longer body is cut there and the connection dropped. */
async function readUpTo(reply: IncomingMessage, maxBytes: number): Promise<{ bytes: Buffer; cut: boolean }> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of reply) {
    const part = chunk as Buffer
    if (size + part.length > maxBytes) {
      chunks.push(part.subarray(0, maxBytes - size))
      // Leaving the loop destroys the reply, which closes the connection.
      return { bytes: Buffer.concat(chunks), cut: true }
    }
    chunks.push(part)
    size += part.length
  }
  return { bytes: Buffer.concat(chunks), cut: false }
}

/** The error for a failure reply: the service's kind of failure as the seam's error code. */
function failureOf(status: number, body: Buffer): WebError {
  let failure: unknown
  try {
    failure = JSON.parse(body.toString('utf8'))
  } catch {
    // Not the service's JSON: reported below as an unreadable reply.
  }
  const { error, message } = (typeof failure === 'object' && failure !== null ? failure : {}) as Record<string, unknown>
  if (typeof error !== 'string' || typeof message !== 'string') {
    return new WebError(`the browser render service answered HTTP ${status} without a readable reason`, 'WEB_PROVIDER_ERROR')
  }
  if (error === 'blocked') return new WebError(`the browser render service refused the URL: ${quoted(message)}`, 'WEB_BLOCKED_URL')
  if (error === 'timeout') return new WebError(`the browser render timed out: ${quoted(message)}`, 'WEB_FETCH_TIMEOUT')
  return new WebError(`the browser render failed (${quoted(error)}): ${quoted(message)}`, 'WEB_PROVIDER_ERROR')
}

/** The page of a success reply, with its headers validated. */
function outcomeOf(reply: IncomingMessage, bytes: Buffer, cut: boolean): RenderOutcome {
  const status = reply.headers[HEADER_STATUS]
  const encodedUrl = reply.headers[HEADER_URL]
  const truncated = reply.headers[HEADER_TRUNCATED]
  const unreadable = new WebError('the browser render service sent a reply this provider cannot read', 'WEB_PROVIDER_ERROR')
  if (typeof status !== 'string' || !/^[1-5][0-9]{2}$/.test(status)) throw unreadable
  if (typeof encodedUrl !== 'string' || (truncated !== '0' && truncated !== '1')) throw unreadable
  let url: string
  try {
    url = decodeURIComponent(encodedUrl)
  } catch {
    // A malformed percent-escape: not something the service writes.
    throw unreadable
  }
  // Invalid UTF-8, such as a character cut by the cap, decodes to the replacement character.
  return { url, statusCode: Number(status), html: new TextDecoder().decode(bytes), truncated: cut || truncated === '1' }
}

/**
 * Ask the render service for one page.
 *
 * @param socketPath - the service's Unix domain socket.
 * @param order - the URL and the time the service may spend on it.
 * @param maxBytes - most bytes of HTML read; a longer document is cut there and marked truncated.
 * @param signal - cancels the request and its read.
 * @returns the page.
 * @throws WebError `WEB_BLOCKED_URL` when the service or its proxy refused the URL,
 *   `WEB_FETCH_TIMEOUT` when the page did not load in time, `WEB_PROVIDER_ERROR` when the service
 *   is unreachable, failed, or sent an unreadable reply; the signal's reason once it is aborted.
 */
export async function requestRender(
  socketPath: string,
  order: RenderRequest,
  maxBytes: number,
  signal: AbortSignal,
): Promise<RenderOutcome> {
  try {
    const reply = await send(socketPath, order, signal)
    const ok = reply.statusCode === 200
    const { bytes, cut } = await readUpTo(reply, ok ? maxBytes : MAX_FAILURE_BYTES)
    if (!ok) throw failureOf(reply.statusCode as number, bytes)
    return outcomeOf(reply, bytes, cut)
  } catch (error: unknown) {
    // Cancelled or out of time: the caller classifies the signal's reason.
    signal.throwIfAborted()
    if (error instanceof WebError) throw error
    // What is left is an error of Node's socket or of its HTTP parser, and each of those has a code.
    const code = (error as NodeJS.ErrnoException).code as string
    throw new WebError(`the browser render service is not reachable (${code})`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
}
