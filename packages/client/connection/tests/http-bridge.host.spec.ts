import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { bridge } from '../src/http-bridge.ts'

type Carrier = Parameters<typeof bridge>[3]

/** A carrier that writes the complete body as given (the gzip carriage is the webserver's own suite). */
const passThrough: Carrier = {
  send: async (_req, res, status, headers, body) => { res.writeHead(status, headers); res.end(body) },
}

/** A bodyless GET for the given path. */
function getRequest(url: string): IncomingMessage {
  const request = Readable.from([]) as unknown as IncomingMessage
  Object.assign(request, { url, method: 'GET', headers: {} })
  return request
}

/** A response fake recording what the bridge wrote to it directly. */
function recordingResponse(): { response: ServerResponse; heads: unknown[][]; writes: string[]; ended: () => boolean } {
  const heads: unknown[][] = []
  const writes: string[] = []
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writeHead(...args: unknown[]) { heads.push(args); return this },
    write(chunk: Uint8Array) { writes.push(Buffer.from(chunk).toString()); return true },
    end(this: { writableEnded: boolean }) { this.writableEnded = true; return this },
  })
  return { response: response as unknown as ServerResponse, heads, writes, ended: () => response.writableEnded }
}

describe('HTTP bridge abort', () => {
  it('destroys a declared-oversize request instead of draining it', async () => {
    const destroyed: true[] = []
    const request = Readable.from([]) as unknown as IncomingMessage
    Object.assign(request, {
      url: '/api/session.prompt',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '999999' },
      destroy: () => { destroyed.push(true) },
    })
    let status: number | undefined
    let headers: unknown
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead(code: number, values?: unknown) { status = code; headers = values; return this },
      write() { return true },
      end(this: { writableEnded: boolean }) { this.writableEnded = true; return this },
    }) as unknown as ServerResponse

    await bridge(request, response, {
      fetch: () => { throw new Error('a rejected request must never reach the handler') },
    }, passThrough, 1000)
    // The socket must not stay parked draining a body the client can trickle
    // at will after the rejection — same discipline as the chunked overrun.
    expect(status).toBe(413)
    expect(headers).toMatchObject({ connection: 'close' })
    expect(destroyed).toHaveLength(1)
  })

  it('aborts a pending native picker request when the browser disconnects', async () => {
    const body = JSON.stringify({
      type: 'client-request', rpcId: 'picker-1', method: 'host.pickDirectory', payload: {},
    })
    const request = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage
    Object.assign(request, {
      url: '/api/host.pickDirectory',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })

    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writeHead() { return this },
      write() { return true },
      end() { this.writableEnded = true; return this },
    }) as unknown as ServerResponse

    let resolveStarted!: () => void
    const started = new Promise<void>((resolve) => { resolveStarted = resolve })
    let carrierSignal: AbortSignal | undefined
    const pending = bridge(request, response, {
      fetch: async (input) => {
        const fetchRequest = input
        carrierSignal = fetchRequest.signal
        resolveStarted()
        if (!fetchRequest.signal.aborted) {
          await new Promise<void>((resolve) => {
            fetchRequest.signal.addEventListener('abort', () => { resolve() }, { once: true })
          })
        }
        return Response.json({ aborted: fetchRequest.signal.aborted })
      },
    }, passThrough, Number.MAX_SAFE_INTEGER)
    await started
    response.emit('close')
    await pending
    expect(carrierSignal?.aborted).toBe(true)
  })
})

describe('HTTP bridge response carriage', () => {
  it.each([
    ['application/json'],
    ['application/json; charset=utf-8'],
    ['Application/JSON;charset=utf-8'],
  ])('hands a %s document to the carrier whole', async (contentType) => {
    const value = { type: 'server-response', rows: ['a', 'b'] }
    const sent: { status: number; headers: Readonly<Record<string, string>>; body: string }[] = []
    const { response, heads, writes } = recordingResponse()
    const request = getRequest('/api/session.list')
    await bridge(request, response, {
      fetch: async () => new Response(JSON.stringify(value), { status: 201, headers: { 'content-type': contentType, 'x-kept': 'yes' } }),
    }, {
      send: async (req, res, status, headers, body) => {
        expect(req).toBe(request)
        expect(res).toBe(response)
        sent.push({ status, headers, body: body.toString() })
      },
    })
    expect(sent).toEqual([{
      status: 201,
      headers: { 'content-type': contentType, 'x-kept': 'yes' },
      body: JSON.stringify(value),
    }])
    // The carrier owns the whole response: the bridge wrote nothing itself.
    expect(heads).toEqual([])
    expect(writes).toEqual([])
  })

  it.each([
    ['an event stream', { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }],
    ['a download', { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="log.zip"' }],
    ['a JSON text sequence', { 'content-type': 'application/json-seq' }],
    ['a body with no declared type', {}],
  ])('streams %s chunk by chunk and never collects it', async (_label, headers: Record<string, string>) => {
    const { response, heads, writes, ended } = recordingResponse()
    const frames = ['data: one\n\n', 'data: two\n\n']
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame))
        controller.close()
      },
    })
    await bridge(getRequest('/api/events.mux'), response, {
      fetch: async () => new Response(stream, { headers }),
    }, {
      send: () => { throw new Error('a streamed body must never be collected') },
    })
    expect(heads).toEqual([[200, headers]])
    expect(writes).toEqual(frames)
    expect(ended()).toBe(true)
  })

  it('ends a bodyless response without the carrier, whatever type it declares', async () => {
    for (const headers of [{}, { 'content-type': 'application/json' }]) {
      const { response, heads, writes, ended } = recordingResponse()
      await bridge(getRequest('/api/session.export'), response, {
        fetch: async () => new Response(null, { status: 204, headers }),
      }, {
        send: () => { throw new Error('there is no body to carry') },
      })
      expect(heads).toEqual([[204, headers]])
      expect(writes).toEqual([])
      expect(ended()).toBe(true)
    }
  })
})
