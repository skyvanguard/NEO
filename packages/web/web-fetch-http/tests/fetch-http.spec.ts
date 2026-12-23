import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lookup } from 'node:dns/promises'
import { lookup as lookupCb } from 'node:dns'
import { guardedLookup } from '../src/provider.ts'

// Typed handle over the mocked node:dns callback lookup (undici's pinned connector uses it).
type DnsCb = (err: Error | null, addrs: { address: string; family: number }[]) => void
const dnsCbMock = vi.mocked(lookupCb as unknown as (host: string, opts: object, cb: DnsCb) => void)

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))
vi.mock('node:dns', () => ({ lookup: vi.fn() }))
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net'
import { Context } from '@neo/cordis'
import WebRuntime from '@neo/web'
import { HttpFetchProvider, LOCAL_FETCH_PROVIDER_ID } from '@neo/web-fetch-http'
import type { HttpFetchLimits } from '@neo/web-fetch-http'
import * as fetchPlugin from '@neo/web-fetch-http'
import { isBlockedAddress } from '@neo/web-fetch-http/address'
import { classifyContentType, decoderForCharset, parseCharset, staysOnSameHost, validateFetchUrl } from '../src/policy.ts'

const limits: HttpFetchLimits = {
  maxUrlLength: 2048,
  maxResponseBytes: 5_000_000,
  maxPdfBytes: 20_000_000,
  timeoutMs: 5_000,
  maxRedirects: 5,
  userAgent: 'test-agent/1.0',
  // The test server lives on 127.0.0.1; the harness opts in so the guard does
  // not block it. Production defaults to allowPrivateAddresses:false.
  allowPrivateAddresses: true,
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void

let server: Server
let base: string
let handler: Handler

beforeEach(async () => {
  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('default') }
  server = createServer((req, res) => { handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  base = `http://127.0.0.1:${port}`
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await new Promise<void>(resolve => server.close(() => { resolve() }))
})

function provider(overrides: Partial<HttpFetchLimits> = {}): HttpFetchProvider {
  return new HttpFetchProvider({ ...limits, ...overrides })
}

describe('policy helpers', () => {
  it('validates scheme, credentials, and length', () => {
    expect(validateFetchUrl('https://example.com/x', 2048).hostname).toBe('example.com')
    expect(() => validateFetchUrl('ftp://example.com', 2048)).toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
    expect(() => validateFetchUrl('not a url', 2048)).toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
    expect(() => validateFetchUrl('https://user:pass@example.com', 2048)).toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
    expect(() => validateFetchUrl(`https://example.com/${'a'.repeat(3000)}`, 2048)).toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
  })

  it('classifies content types', () => {
    expect(classifyContentType('text/html; charset=utf-8')).toBe('html')
    expect(classifyContentType('application/xhtml+xml')).toBe('html')
    expect(classifyContentType('text/plain')).toBe('text')
    expect(classifyContentType('application/json')).toBe('text')
    expect(classifyContentType('application/pdf')).toBe('pdf')
    expect(classifyContentType('Application/PDF; qs=0.001')).toBe('pdf')
    // The declared type decides: bytes that may or may not be a PDF are not sniffed.
    expect(classifyContentType('application/octet-stream')).toBeUndefined()
    expect(classifyContentType('image/png')).toBeUndefined()
    expect(classifyContentType(null)).toBeUndefined()
  })

  /** `staysOnSameHost` for a redirect from `current` to `target`. */
  const follows = (current: string, target: string): boolean => staysOnSameHost(new URL(target), new URL(current))

  it('follows a redirect within one origin, whatever the path', () => {
    expect(follows('https://a.com/x', 'https://a.com/y')).toBe(true)
    expect(follows('http://a.com:8080/x', 'http://a.com:8080/y')).toBe(true)
  })

  it('follows an upgrade from http to https between the default ports', () => {
    expect(follows('http://a.com/x', 'https://a.com/x')).toBe(true)
    expect(follows('http://a.com:80/x', 'https://a.com:443/y')).toBe(true)
  })

  it('follows a leading www. label being added or removed, alone or with the upgrade', () => {
    expect(follows('https://a.com/', 'https://www.a.com/')).toBe(true)
    expect(follows('https://www.a.com/', 'https://a.com/')).toBe(true)
    expect(follows('http://a.com/', 'https://www.a.com/')).toBe(true)
    expect(follows('http://www.a.com/', 'https://a.com/')).toBe(true)
    expect(follows('https://a.com:8443/', 'https://www.a.com:8443/')).toBe(true)
  })

  it('refuses a downgrade to http', () => {
    expect(follows('https://a.com/', 'http://a.com/')).toBe(false)
    expect(follows('https://a.com/', 'http://www.a.com/')).toBe(false)
  })

  it('refuses any other host name', () => {
    expect(follows('https://a.com/', 'https://b.com/')).toBe(false)
    expect(follows('https://a.com/', 'https://m.a.com/')).toBe(false)
    expect(follows('https://a.com/', 'https://www.www.a.com/')).toBe(false)
    expect(follows('https://a.com/', 'https://www.b.com/')).toBe(false)
    expect(follows('https://a.com/', 'https://a.com.evil.test/')).toBe(false)
    expect(follows('https://a.com/', 'https://wwwa.com/')).toBe(false)
  })

  it('refuses a port change other than the upgrade between default ports', () => {
    expect(follows('https://a.com/', 'https://a.com:8443/')).toBe(false)
    expect(follows('http://a.com/', 'https://a.com:8443/')).toBe(false)
    expect(follows('http://a.com:8080/', 'https://a.com/')).toBe(false)
    expect(follows('http://a.com:8080/', 'https://a.com:8080/')).toBe(false)
    expect(follows('https://a.com/', 'https://www.a.com:8443/')).toBe(false)
  })

  it('refuses a scheme change that is not http to https', () => {
    expect(follows('http://a.com/', 'ftp://a.com/')).toBe(false)
  })

  it('parses the charset parameter', () => {
    expect(parseCharset('text/html; charset=UTF-8')).toBe('utf-8')
    expect(parseCharset('text/plain; charset="iso-8859-1"')).toBe('iso-8859-1')
    expect(parseCharset('text/plain')).toBeUndefined()
    expect(parseCharset(null)).toBeUndefined()
  })

  it('builds a decoder for a charset and defaults to UTF-8', () => {
    expect(decoderForCharset(undefined).encoding).toBe('utf-8')
    expect(decoderForCharset('iso-8859-1').encoding).toBe('windows-1252')
    expect(() => decoderForCharset('not-a-charset')).toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })

  it('flags private, loopback, link-local, and reserved IPv4 literals', () => {
    for (const blocked of [
      '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254',
      '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.168.1.1', '198.18.0.1',
      '224.0.0.1', '240.0.0.1', '255.255.255.255',
    ]) expect(isBlockedAddress(blocked), blocked).toBe(true)
  })

  it('allows public IPv4 literals', () => {
    for (const ok of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '192.169.0.1', '199.36.158.100', '223.255.255.255']) {
      expect(isBlockedAddress(ok), ok).toBe(false)
    }
  })

  it('flags internal IPv6 literals including embedded IPv4', () => {
    for (const blocked of [
      '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
      '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::7f00:1', '64:ff9b::127.0.0.1', '::7f00:1',
      '2002:7f00:0001::1', '2002:c0a8:0101::1', '0:0:0:0:0:0:0:1',
      'fe80::1%eth0',
    ]) expect(isBlockedAddress(blocked), blocked).toBe(true)
  })

  it('blocks every internal IPv6 range on its own rule, even behind a public-looking IPv4 tail', () => {
    // Each literal ends in 8.8.8.8, so only its own prefix rule can block it: an
    // embedding rule that misfired first would classify the public tail and allow it.
    for (const blocked of [
      'fc00::808:808', 'fdff:ffff::808:808', 'fc00::ffff:808:808', // fc00::/7 unique local
      'fe80::808:808', 'febf:ffff::808:808', 'fe80::ffff:808:808', 'fe80::ff:808:808', // fe80::/10 link-local
      'ff02::808:808', 'ff02:808:808::1', // ff00::/8 multicast
    ]) expect(isBlockedAddress(blocked), blocked).toBe(true)
  })

  it('allows public IPv6 literals that sit next to an internal prefix or embedding', () => {
    for (const ok of [
      '2606:ff9b::a00:1', '2606:9b::a00:1', // NAT64-looking tail outside 64:ff9b::/96
      '2a80::1', // outside fe80::/10
    ]) expect(isBlockedAddress(ok), ok).toBe(false)
  })

  it('blocks credentials in any form and accepts a URL of exactly the maximum length', () => {
    for (const withCredentials of [
      'https://user@example.com', 'https://:pass@example.com', 'https://u@example.com', 'https://:p@example.com',
    ]) {
      expect(() => validateFetchUrl(withCredentials, 2048), withCredentials)
        .toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
    }
    const atLimit = `https://example.com/${'a'.repeat(30)}`
    expect(validateFetchUrl(atLimit, atLimit.length).href).toBe(atLimit)
    expect(() => validateFetchUrl(atLimit, atLimit.length - 1)).toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
  })

  it('treats XML and structured-syntax JSON/XML media types as text', () => {
    for (const mime of ['application/xml', 'application/ld+json', 'application/atom+xml']) {
      expect(classifyContentType(mime), mime).toBe('text')
    }
  })

  it('allows public IPv6 literals and returns false for hostnames', () => {
    expect(isBlockedAddress('2606:4700:4700::1111')).toBe(false)
    expect(isBlockedAddress('::ffff:8.8.8.8')).toBe(false)
    expect(isBlockedAddress('2002:0808:0808::1')).toBe(false)
    expect(isBlockedAddress('::808:808')).toBe(false)
    expect(isBlockedAddress('example.com')).toBe(false)
    expect(isBlockedAddress('not-an-ip')).toBe(false)
    expect(isBlockedAddress('256.256.256.256')).toBe(false)
  })
})

describe('HttpFetchProvider success', () => {
  it('fetches a text body', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('hello world') }
    const result = await provider().fetch({ url: base })
    expect(provider().available()).toBe(true)
    expect(result.statusCode).toBe(200)
    expect(result.body).toEqual({ kind: 'text', content: 'hello world' })
    expect(result.truncated).toBe(false)
  })

  it('fetches an html body and classifies it as html', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>hi</h1>') }
    const result = await provider().fetch({ url: base })
    expect(result.body).toEqual({ kind: 'html', content: '<h1>hi</h1>' })
  })

  it('sends the configured user agent', async () => {
    let seen: string | undefined
    handler = (req, res) => { seen = req.headers['user-agent']; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok') }
    await provider().fetch({ url: base })
    expect(seen).toBe('test-agent/1.0')
  })

  it('returns a non-2xx response as a result, not an error', async () => {
    handler = (_req, res) => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope') }
    const result = await provider().fetch({ url: base })
    expect(result.statusCode).toBe(404)
    expect(result.body).toEqual({ kind: 'text', content: 'nope' })
  })
})

describe('HttpFetchProvider caps', () => {
  it('rejects an over-cap Content-Length with WEB_FETCH_TOO_LARGE', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '999999' }); res.end('x'.repeat(999999)) }
    await expect(provider({ maxResponseBytes: 10 }).fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_FETCH_TOO_LARGE' }))
  })

  it('truncates a stream that grows past the byte cap', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('abcdefghij') }
    const result = await provider({ maxResponseBytes: 4 }).fetch({ url: base })
    expect(result.body).toMatchObject({ content: 'abcd' })
    expect(result.truncated).toBe(true)
  })

  it('does not flag a body that exactly fills the byte cap as truncated', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('abcd') }
    const result = await provider({ maxResponseBytes: 4 }).fetch({ url: base })
    expect(result.body).toMatchObject({ content: 'abcd' })
    expect(result.truncated).toBe(false)
  })

  it('returns a long body whole: the byte cap is the only size limit', async () => {
    // 300,000 characters, three times the character cap this provider used to apply before the
    // consumer could extract a page's main content.
    const page = `<html><body>${'<p>paragraph of text</p>'.repeat(12_500)}</body></html>`
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page) }
    const result = await provider().fetch({ url: base })
    expect(result.body).toMatchObject({ content: page })
    expect(result.truncated).toBe(false)
  })

  it('returns a PDF whole, as the bytes received', async () => {
    // Bytes above 0x7F that are not valid UTF-8: a decoded body would have replaced them.
    const file = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0xfe, 0x00, 0x80])
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(file) }
    const result = await provider().fetch({ url: `${base}/paper.pdf` })
    expect(result).toEqual({ url: `${base}/paper.pdf`, statusCode: 200, body: { kind: 'pdf', bytes: file }, truncated: false })
  })

  it('asks for PDF beside the text types it reads', async () => {
    let accept: string | undefined
    handler = (req, res) => { accept = req.headers.accept; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok') }
    await provider().fetch({ url: base })
    expect(accept).toBe('text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8,application/pdf;q=0.8')
  })

  it('holds a PDF to its own byte cap, not to the cap on text', async () => {
    const file = new Uint8Array(64).fill(0x41)
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(file) }
    const result = await provider({ maxResponseBytes: 8, maxPdfBytes: 64 }).fetch({ url: base })
    expect(result.body).toEqual({ kind: 'pdf', bytes: file })
    expect(result.truncated).toBe(false)
  })

  it('refuses a PDF whose declared length is over its cap', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': '65' }); res.end(new Uint8Array(65)) }
    await expect(provider({ maxPdfBytes: 64 }).fetch({ url: base }))
      .rejects.toMatchObject({ code: 'WEB_FETCH_TOO_LARGE', message: 'response exceeds the maximum of 64 bytes' })
  })

  it('refuses a PDF that grows past its cap without declaring a length: a PDF cut short cannot be read', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(new Uint8Array(65)) }
    await expect(provider({ maxPdfBytes: 64 }).fetch({ url: base }))
      .rejects.toMatchObject({ code: 'WEB_FETCH_TOO_LARGE', message: 'response exceeds the maximum of 64 bytes' })
  })

  it('rejects an unsupported content type', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end('binary') }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })

  it('rejects a response with no content type at all', async () => {
    handler = (_req, res) => { res.writeHead(200); res.end('no type') }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })

  it('accepts a declared content-length within the cap', async () => {
    handler = (_req, res) => { const body = 'sized'; res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(body.length) }); res.end(body) }
    const result = await provider().fetch({ url: base })
    expect(result.body).toMatchObject({ content: 'sized' })
  })

  it('decodes a non-UTF-8 declared charset', async () => {
    // 0xE9 is "é" in ISO-8859-1; decoded as UTF-8 it would be a replacement char.
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain; charset=iso-8859-1' }); res.end(Buffer.from([0x63, 0x61, 0x66, 0xE9])) }
    const result = await provider().fetch({ url: base })
    expect(result.body).toMatchObject({ content: 'café' })
  })

  it('rejects an unsupported declared charset', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain; charset=not-a-charset' }); res.end('x') }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })
})

describe('HttpFetchProvider redirects', () => {
  it('follows a same-origin redirect and reports the final URL', async () => {
    handler = (req, res) => {
      if (req.url === '/start') { res.writeHead(302, { location: '/end' }); res.end() }
      else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('arrived') }
    }
    const result = await provider().fetch({ url: `${base}/start` })
    expect(result.body).toMatchObject({ content: 'arrived' })
    expect(result.url).toBe(`${base}/end`)
  })

  it('blocks a cross-origin redirect with WEB_REDIRECT_BLOCKED', async () => {
    handler = (_req, res) => { res.writeHead(302, { location: 'https://example.com/' }); res.end() }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
  })

  it('re-validates a redirect target, rejecting same-origin credentials in the Location', async () => {
    const { port } = server.address() as AddressInfo
    handler = (_req, res) => { res.writeHead(302, { location: `http://user:pass@127.0.0.1:${port}/` }); res.end() }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })

  it('rejects exceeding the redirect hop cap', async () => {
    handler = (req, res) => {
      const n = Number(new URL(req.url ?? '/', base).searchParams.get('n') ?? '0')
      res.writeHead(302, { location: `/?n=${n + 1}` })
      res.end()
    }
    await expect(provider({ maxRedirects: 2 }).fetch({ url: `${base}/?n=0` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
  })

  it('follows exactly maxRedirects hops: a chain landing on the Nth redirect succeeds', async () => {
    // maxRedirects: 2 → /?n=0 → /?n=1 → /?n=2(200). Exactly 2 redirects + 1
    // final = 3 requests; the cap is inclusive of the landing request.
    let requests = 0
    handler = (req, res) => {
      requests++
      const n = Number(new URL(req.url ?? '/', base).searchParams.get('n') ?? '0')
      if (n >= 2) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('landed') }
      else { res.writeHead(302, { location: `/?n=${n + 1}` }); res.end() }
    }
    const result = await provider({ maxRedirects: 2 }).fetch({ url: `${base}/?n=0` })
    expect(result.body).toMatchObject({ content: 'landed' })
    expect(requests).toBe(3)
  })

  it('makes exactly maxRedirects+1 requests before blocking an over-long chain', async () => {
    // maxRedirects: 2 on an infinite chain: requests at n=0,1,2 (the 3rd is the
    // over-limit redirect, refused before its Location is followed) = 3 total.
    let requests = 0
    handler = (req, res) => {
      requests++
      const n = Number(new URL(req.url ?? '/', base).searchParams.get('n') ?? '0')
      res.writeHead(302, { location: `/?n=${n + 1}` })
      res.end()
    }
    await expect(provider({ maxRedirects: 2 }).fetch({ url: `${base}/?n=0` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED', message: 'exceeded the maximum of 2 redirects' }))
    expect(requests).toBe(3)
  })

  it('reports an over-limit redirect as "exceeded", not cross-origin, even when the over-limit hop points cross-origin', async () => {
    // The redirect budget is checked BEFORE the over-limit hop's target is
    // origin-validated, so the diagnosis is "exceeded", not "cross-origin".
    handler = (req, res) => {
      const n = Number(new URL(req.url ?? '/', base).searchParams.get('n') ?? '0')
      const location = n === 0 ? '/?n=1' : 'https://example.com/'
      res.writeHead(302, { location })
      res.end()
    }
    await expect(provider({ maxRedirects: 1 }).fetch({ url: `${base}/?n=0` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED', message: 'exceeded the maximum of 1 redirects' }))
  })

  it('maxRedirects: 0 follows no redirect but still fetches a direct 200', async () => {
    handler = (req, res) => {
      if (req.url === '/r') { res.writeHead(302, { location: '/done' }); res.end() }
      else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('direct') }
    }
    await expect(provider({ maxRedirects: 0 }).fetch({ url: `${base}/r` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
    const direct = await provider({ maxRedirects: 0 }).fetch({ url: `${base}/done` })
    expect(direct.body).toMatchObject({ content: 'direct' })
  })

  it('treats a redirect without a Location header as a provider error', async () => {
    handler = (_req, res) => { res.writeHead(302); res.end() }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
  })

  describe('across http/https and www on one host', () => {
    /** Answer each requested URL from a table; an unlisted URL fails the test. */
    function stubSite(site: Record<string, { status: number; location?: string; body?: string }>): string[] {
      const requested: string[] = []
      vi.stubGlobal('fetch', vi.fn(async (input: URL) => {
        const url = input.toString()
        requested.push(url)
        const entry = site[url]
        if (entry === undefined) throw new Error(`unexpected request to ${url}`)
        return new Response(entry.body ?? null, {
          status: entry.status,
          headers: entry.location === undefined ? { 'content-type': 'text/plain' } : { location: entry.location },
        })
      }))
      return requested
    }

    it('follows an http to https upgrade on the same host and reports the final URL', async () => {
      const requested = stubSite({
        'http://example.test/page': { status: 301, location: 'https://example.test/page' },
        'https://example.test/page': { status: 200, body: 'secure' },
      })
      const result = await provider().fetch({ url: 'http://example.test/page' })
      expect(result).toMatchObject({ url: 'https://example.test/page', statusCode: 200, body: { content: 'secure' } })
      expect(requested).toEqual(['http://example.test/page', 'https://example.test/page'])
    })

    it('follows www being added and then removed, each hop counting against the cap', async () => {
      const site = {
        'http://example.test/': { status: 301, location: 'https://www.example.test/' },
        'https://www.example.test/': { status: 302, location: 'https://example.test/home' },
        'https://example.test/home': { status: 200, body: 'home' },
      }
      stubSite(site)
      await expect(provider({ maxRedirects: 2 }).fetch({ url: 'http://example.test/' }))
        .resolves.toMatchObject({ url: 'https://example.test/home', body: { content: 'home' } })
      const requested = stubSite(site)
      await expect(provider({ maxRedirects: 1 }).fetch({ url: 'http://example.test/' }))
        .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED', message: 'exceeded the maximum of 1 redirects' }))
      expect(requested).toEqual(['http://example.test/', 'https://www.example.test/'])
    })

    it.each([
      ['a downgrade to http', 'https://example.test/', 'http://example.test/', 'http://example.test'],
      ['another host', 'https://example.test/', 'https://other.test/', 'https://other.test'],
      ['another subdomain', 'https://example.test/', 'https://login.example.test/', 'https://login.example.test'],
      ['another port', 'http://example.test/', 'https://example.test:8443/', 'https://example.test:8443'],
    ])('refuses %s with the cross-origin message and never requests the target', async (_label, from, to, origin) => {
      const requested = stubSite({ [from]: { status: 302, location: to } })
      await expect(provider().fetch({ url: from })).rejects.toThrow(expect.objectContaining({
        code: 'WEB_REDIRECT_BLOCKED',
        message: `cross-origin redirect to ${origin} is not followed automatically; retry against that URL directly`,
      }))
      expect(requested).toEqual([from])
    })

    it('validates the upgraded target as a request URL before following it', async () => {
      const requested = stubSite({ 'http://example.test/': { status: 301, location: 'https://user:secret@example.test/' } })
      await expect(provider().fetch({ url: 'http://example.test/' }))
        .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
      expect(requested).toEqual(['http://example.test/'])
    })
  })

  it('follows a relative same-origin redirect', async () => {
    handler = (req, res) => {
      if (req.url === '/a') { res.writeHead(301, { location: 'b' }); res.end() }
      else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('landed') }
    }
    const result = await provider().fetch({ url: `${base}/a` })
    expect(result.body).toMatchObject({ content: 'landed' })
  })
})

describe('HttpFetchProvider invalid URLs and abort', () => {
  it('rejects a non-http scheme before any network access', async () => {
    await expect(provider().fetch({ url: 'ftp://example.com' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
  })

  it('rejects credentials in the URL', async () => {
    await expect(provider().fetch({ url: 'http://user:pass@127.0.0.1/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })

  it('honors a pre-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(provider().fetch({ url: base }, controller.signal))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))
  })

  it('aborts an in-flight fetch via the signal', async () => {
    handler = (_req, _res) => { /* never responds */ }
    const controller = new AbortController()
    const promise = provider().fetch({ url: base }, controller.signal)
    controller.abort()
    await expect(promise).rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))
  })

  it('times out a slow response with WEB_FETCH_TIMEOUT', async () => {
    handler = (_req, _res) => { /* never responds */ }
    await expect(provider({ timeoutMs: 50 }).fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_FETCH_TIMEOUT' }))
  })

  it('classifies a timeout DURING the body read as WEB_FETCH_TIMEOUT, not WEB_ABORTED', async () => {
    // Promise body that resolves headers (so fetch() returns) but a content-length
    // that outlasts the bytes sent, so readCapped()'s reader awaits more and the
    // timeout fires mid-read — the reader then surfaces a generic AbortError that
    // must still be recovered as the timeout reason via signal.reason.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' })
      res.write('partial')
      // never send the remaining bytes nor end the response
    }
    await expect(provider({ timeoutMs: 80 }).fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_FETCH_TIMEOUT' }))
  })

})

describe('HttpFetchProvider network failures name their cause', () => {
  /** A raw TCP server whose port the test fetches as if it spoke HTTP. */
  async function rawServer(onConnection: (socket: Socket) => void): Promise<{ url: string; close: () => Promise<void> }> {
    const raw = createTcpServer(onConnection)
    await new Promise<void>(resolve => raw.listen(0, '127.0.0.1', resolve))
    const { port } = raw.address() as AddressInfo
    return { url: `http://127.0.0.1:${port}/`, close: () => new Promise<void>(resolve => raw.close(() => { resolve() })) }
  }

  it('reports a refused connection with its code and target', async () => {
    // A port that was listening a moment ago and is now closed: a real refusal, not an abort.
    const closed = await rawServer(() => {})
    await closed.close()
    const { host } = new URL(closed.url)
    await expect(provider().fetch({ url: closed.url })).rejects.toThrow(expect.objectContaining({
      code: 'WEB_PROVIDER_ERROR',
      message: `web fetch failed: connection refused by ${host} (ECONNREFUSED)`,
    }))
  })

  it('reports a connection the server closed without answering', async () => {
    const dropping = await rawServer((socket) => { socket.destroy() })
    const { host } = new URL(dropping.url)
    try {
      await expect(provider().fetch({ url: dropping.url })).rejects.toThrow(expect.objectContaining({
        code: 'WEB_PROVIDER_ERROR',
        message: `web fetch failed: ${host} closed the connection before the response was complete (UND_ERR_SOCKET)`,
      }))
    } finally {
      await dropping.close()
    }
  })

  it('reports a reply that is not HTTP in the parser\'s words', async () => {
    const garbage = await rawServer((socket) => { socket.on('data', () => { socket.end('SSH-2.0-OpenSSH_9.6\r\n') }) })
    try {
      await expect(provider().fetch({ url: garbage.url })).rejects.toThrow(expect.objectContaining({
        code: 'WEB_PROVIDER_ERROR',
        message: expect.stringMatching(/^web fetch failed: Response does not match the HTTP\/1\.1 protocol/) as string,
      }))
    } finally {
      await garbage.close()
    }
  })

  it('reports a connection lost while the body was being read', async () => {
    const half = await rawServer((socket) => {
      socket.on('data', () => {
        socket.write('HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 100\r\n\r\npartial')
        setTimeout(() => { socket.destroy() }, 50)
      })
    })
    const { host } = new URL(half.url)
    try {
      await expect(provider().fetch({ url: half.url })).rejects.toThrow(expect.objectContaining({
        code: 'WEB_PROVIDER_ERROR',
        message: `web fetch failed: ${host} closed the connection before the response was complete (UND_ERR_SOCKET)`,
      }))
    } finally {
      await half.close()
    }
  })

  it('keeps the rejection as the cause and leaves stack frames out of the message', async () => {
    const rejection = new TypeError('fetch failed', { cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }) })
    vi.stubGlobal('fetch', vi.fn(async () => { throw rejection }))
    const error = await provider().fetch({ url: 'https://expired.test/' }).catch((reason: unknown) => reason) as Error
    expect(error.message).toBe('web fetch failed: TLS certificate problem: certificate has expired (CERT_HAS_EXPIRED)')
    expect(error.cause).toBe(rejection)
    expect(error.message).not.toMatch(/\n|\bat /)
  })
})

describe('HttpFetchProvider body cancellation on error paths', () => {
  /** A fake Response whose body.cancel is observable. */
  type FakeInit = { status: number; headers: Record<string, string>; location?: string }
  function fakeResponse(init: FakeInit): { response: Response; cancelled: () => boolean } {
    let cancelled = false
    const headers = new Headers(init.headers)
    if (init.location !== undefined) headers.set('location', init.location)
    const response = {
      status: init.status,
      headers,
      body: { cancel: () => { cancelled = true; return Promise.resolve() } },
    } as unknown as Response
    return { response, cancelled: () => cancelled }
  }

  it('cancels the body when a cross-origin redirect is blocked', async () => {
    const { response, cancelled } = fakeResponse({ status: 302, headers: {}, location: 'https://elsewhere.test/' })
    vi.stubGlobal('fetch', vi.fn(async () => response))
    await expect(provider().fetch({ url: 'http://127.0.0.1:9/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
    expect(cancelled()).toBe(true)
  })

  it('cancels the body when an unsupported charset is rejected', async () => {
    const { response, cancelled } = fakeResponse({ status: 200, headers: { 'content-type': 'text/plain; charset=not-a-charset' } })
    vi.stubGlobal('fetch', vi.fn(async () => response))
    await expect(provider().fetch({ url: 'http://127.0.0.1:9/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
    expect(cancelled()).toBe(true)
  })

  it('cancels the body when a redirect has no Location header', async () => {
    const { response, cancelled } = fakeResponse({ status: 302, headers: {} })
    vi.stubGlobal('fetch', vi.fn(async () => response))
    await expect(provider().fetch({ url: 'http://127.0.0.1:9/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
    expect(cancelled()).toBe(true)
  })
})

describe('HttpFetchProvider SSRF address guard', () => {
  const guarded = () => provider({ allowPrivateAddresses: false })
  const okResponse = () => new Response('ok', { headers: { 'content-type': 'text/plain' } })
  const lookupMock = vi.mocked(lookup as unknown as (host: string, opts: { all: true }) => Promise<{ address: string; family: number }[]>)

  it('refuses a literal private/loopback/link-local IPv4 target before any request', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    for (const url of ['http://127.0.0.1/', 'http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data/']) {
      await expect(guarded().fetch({ url })).rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
    }
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('refuses a bracketed IPv6 loopback literal', async () => {
    vi.stubGlobal('fetch', vi.fn())
    await expect(guarded().fetch({ url: 'http://[::1]/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })

  it('allows a public literal IP and proceeds to fetch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okResponse()))
    const result = await guarded().fetch({ url: 'http://8.8.8.8/' })
    expect(result.body).toEqual({ kind: 'text', content: 'ok' })
  })

  it('refuses a hostname that resolves to a private address', async () => {
    lookupMock.mockResolvedValue([{ address: '10.1.2.3', family: 4 }])
    vi.stubGlobal('fetch', vi.fn())
    const error = await guarded().fetch({ url: 'http://intranet.test/' }).catch((reason: unknown) => reason)
    expect(error).toMatchObject({ code: 'WEB_BLOCKED_URL' })
    expect(String(error)).toContain('10.1.2.3')
  })

  it('allows a hostname that resolves only to public addresses', async () => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    vi.stubGlobal('fetch', vi.fn(async () => okResponse()))
    const result = await guarded().fetch({ url: 'http://example.test/' })
    expect(result.body).toEqual({ kind: 'text', content: 'ok' })
  })

  it('reports an unresolvable host as a provider error that names the host and the resolver code', async () => {
    lookupMock.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND nope.invalid'), { code: 'ENOTFOUND' }))
    vi.stubGlobal('fetch', vi.fn())
    await expect(guarded().fetch({ url: 'http://nope.invalid/' })).rejects.toThrow(expect.objectContaining({
      code: 'WEB_PROVIDER_ERROR',
      message: 'web fetch failed: could not resolve host "nope.invalid" (ENOTFOUND)',
    }))
  })

  it('runs the private-address pre-flight on every followed hop, and refuses a www host that resolves privately', async () => {
    lookupMock.mockClear()
    lookupMock.mockImplementation(async host => [{ address: host === 'www.example.test' ? '10.0.0.7' : '93.184.216.34', family: 4 }])
    const fetchSpy = vi.fn(async () => new Response(null, { status: 301, headers: { location: 'https://www.example.test/' } }))
    vi.stubGlobal('fetch', fetchSpy)
    const error = await guarded().fetch({ url: 'http://example.test/' }).catch((reason: unknown) => reason)
    expect(error).toMatchObject({ code: 'WEB_BLOCKED_URL', message: 'host "www.example.test" resolves to a private or reserved address (10.0.0.7)' })
    expect(lookupMock.mock.calls.map(([host]) => host)).toEqual(['example.test', 'www.example.test'])
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('pins the connection: a host public at pre-flight but private at connect is blocked (rebinding)', async () => {
    // Pre-flight (dns/promises) sees a public address and passes.
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    // The pinned dispatcher's connect-time resolution (node:dns) sees a private
    // address: the connection must be refused before any socket opens.
    dnsCbMock.mockImplementation((_host, _opts, cb) => { cb(null, [{ address: '127.0.0.1', family: 4 }]) })
    await expect(guarded().fetch({ url: 'http://rebind.test/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })
})

describe('guardedLookup connection pinning', () => {
  it('passes through addresses that are all public', () => {
    dnsCbMock.mockImplementation((_host, _opts, cb) => { cb(null, [{ address: '93.184.216.34', family: 4 }]) })
    let error: unknown = 'unset'
    let addresses: unknown
    guardedLookup('example.test', {}, (err, addrs) => { error = err; addresses = addrs })
    expect(error).toBeNull()
    expect(addresses).toEqual([{ address: '93.184.216.34', family: 4 }])
  })

  it('refuses when any resolved address is private or reserved', () => {
    dnsCbMock.mockImplementation((_host, _opts, cb) => {
      cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }])
    })
    let error: unknown
    guardedLookup('intranet.test', {}, (err) => { error = err })
    expect(error).toMatchObject({ code: 'WEB_BLOCKED_URL' })
    expect(String(error)).toContain('10.0.0.5')
  })

  it('forwards a DNS resolution error unchanged', () => {
    const dnsError = Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    dnsCbMock.mockImplementation((_host, _opts, cb) => { cb(dnsError, []) })
    let error: unknown
    guardedLookup('nope.invalid', {}, (err) => { error = err })
    expect(error).toBe(dnsError)
  })
})

describe('web-fetch-http plugin registration', () => {
  it('registers the provider into ctx.web (HMR-safe)', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    const fiber = await ctx.plugin(fetchPlugin, { allowPrivateAddresses: true })
    await expect(ctx.web.fetch({ url: `${base}/` }))
      .resolves.toMatchObject({ statusCode: 200 })
    await fiber.dispose()
    await expect(ctx.web.fetch({ url: `${base}/` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' }))
  })

  it('has no default export (namespace plugin export shape)', () => {
    expect('default' in fetchPlugin).toBe(false)
  })

  it('sends a neutral product User-Agent by default: no vendor name, no URL', async () => {
    let seen: string | undefined
    handler = (req, res) => { seen = req.headers['user-agent']; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok') }
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await ctx.plugin(fetchPlugin, { allowPrivateAddresses: true })
    await ctx.web.fetch({ url: `${base}/` })
    // Every page the agent fetches sees this header, so it must not name a
    // vendor or point at a repository that identifies the operator.
    expect(seen).toBe(fetchPlugin.DEFAULT_USER_AGENT)
    expect(fetchPlugin.DEFAULT_USER_AGENT).toBe('NEO/0.1')
  })

  it('rejects a non-positive resource limit at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { maxResponseBytes: -1 }))
      .rejects.toThrow(/maxResponseBytes must be a positive finite number/)
  })

  it('rejects a non-positive PDF byte cap at construction, and defaults it to 20 MB', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { maxPdfBytes: 0 }))
      .rejects.toThrow(/maxPdfBytes must be a positive finite number/)
    expect(fetchPlugin.DEFAULT_MAX_PDF_BYTES).toBe(20_000_000)
  })

  it('rejects a zero timeout at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { timeoutMs: 0 }))
      .rejects.toThrow(/timeoutMs must be a positive finite number/)
  })

  it('rejects a timeout beyond Node timer range at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { timeoutMs: 2_147_483_648 }))
      .rejects.toThrow(/timeoutMs must be no greater than 2147483647/)
  })

  it('rejects a fractional redirect cap at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { maxRedirects: 1.5 }))
      .rejects.toThrow(/maxRedirects must be a non-negative integer/)
  })

  it('rejects a negative redirect cap at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { maxRedirects: -1 }))
      .rejects.toThrow(/maxRedirects must be a non-negative integer/)
  })

  it('loads a config that still sets the removed maxBodyChars, and ignores it', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('abcdefghij') }
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    // A deployed cordis.yml may still carry the key; it must neither fail the load nor cut the body.
    const legacy = { maxBodyChars: 3, allowPrivateAddresses: true } as fetchPlugin.Config
    const fiber = await ctx.plugin(fetchPlugin, legacy)
    await expect(ctx.web.fetch({ url: `${base}/` })).resolves.toMatchObject({ body: { kind: 'text', content: 'abcdefghij' }, truncated: false })
    await fiber.dispose()
  })

  it('accepts maxRedirects: 0 (follow no redirects) as valid config', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    const fiber = await ctx.plugin(fetchPlugin, { maxRedirects: 0, allowPrivateAddresses: true })
    await expect(ctx.web.fetch({ url: `${base}/` }))
      .resolves.toMatchObject({ statusCode: 200 })
    await fiber.dispose()
  })
})
