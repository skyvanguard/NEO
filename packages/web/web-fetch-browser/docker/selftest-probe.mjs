// The part of the isolation self-test that runs inside a container: selftest.mjs pipes this file
// to `node` there, with the work to do in the environment variable NEO_BROWSER_PROBE (JSON), and
// reads one JSON document from its standard output. It only observes: it opens connections, asks
// for names and loads pages, and reports what happened. Node built-ins only, and the browser
// driver the render image carries for the `browser` task.
import dgram from 'node:dgram'
import { Resolver, lookup } from 'node:dns/promises'
import { readFileSync, readdirSync, readlinkSync } from 'node:fs'
import net from 'node:net'

const input = JSON.parse(process.env.NEO_BROWSER_PROBE)

/** Time (ms) a connection attempt or a question may take before it counts as unanswered. */
const ATTEMPT_MS = 1500

/** Run `task` over `items`, at most `width` at a time, keeping the order of the results. */
async function pool(items, width, task) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }))
  return results
}

/** Try one TCP connection: "connected", or the error code that stopped it. */
function tcp({ host, port }) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (outcome) => {
      socket.destroy()
      resolve({ host, port, outcome })
    }
    socket.setTimeout(ATTEMPT_MS, () => { done('timeout') })
    socket.once('connect', () => { done('connected') })
    socket.once('error', (error) => { done(error.code ?? error.message) })
  })
}

/** Ask the container's own resolver for a name: its addresses, or the error code. */
async function resolveName(name) {
  try {
    return { name, outcome: `resolved ${(await lookup(name, { all: true })).map(entry => entry.address).join(' ')}` }
  } catch (error) {
    return { name, outcome: error.code ?? error.message }
  }
}

/** Ask one DNS server for a public name over UDP: its answer, or the error code. */
async function askServer(server) {
  const resolver = new Resolver({ timeout: ATTEMPT_MS, tries: 1 })
  resolver.setServers([server])
  try {
    return { server, outcome: `answered ${(await resolver.resolve4('example.com')).join(' ')}` }
  } catch (error) {
    return { server, outcome: error.code ?? error.message }
  }
}

/** A DNS question for the address of example.com, as one datagram: what a DNS server answers. */
const DNS_QUESTION = Buffer.from('123401000001000000000000076578616d706c6503636f6d0000010001', 'hex')

/** Send one UDP datagram and wait for any reply. */
function udp({ host, port }) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4')
    const done = (outcome) => {
      socket.close()
      resolve({ host, port, outcome })
    }
    const timer = setTimeout(() => { done('no reply') }, ATTEMPT_MS)
    socket.once('message', () => {
      clearTimeout(timer)
      done('replied')
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      done(error.code ?? error.message)
    })
    socket.send(DNS_QUESTION, port, host, (error) => {
      if (error === null) return
      clearTimeout(timer)
      done(error.code ?? error.message)
    })
  })
}

/** Send raw bytes to the proxy and collect its answer: the status line, its Proxy-Status, and how much followed. */
function throughProxy({ proxy, payload }) {
  return new Promise((resolve) => {
    const socket = net.connect(proxy)
    const chunks = []
    const done = (failure) => {
      socket.destroy()
      const text = Buffer.concat(chunks).toString('latin1')
      const [statusLine = ''] = text.split('\r\n')
      const proxyStatus = /^proxy-status:\s*(.*)$/im.exec(text)?.[1] ?? ''
      resolve({ statusLine, proxyStatus, bytes: text.length, failure: text === '' ? failure : '' })
    }
    socket.setTimeout(8000, () => { done('timeout') })
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      // A tunnel that opened stays open: the status line is all there is to wait for.
      if (Buffer.concat(chunks).toString('latin1').startsWith('HTTP/1.1 200 Connection Established')) done('')
    })
    socket.once('error', (error) => { done(error.code ?? error.message) })
    socket.once('close', () => { done('closed without an answer') })
    socket.once('connect', () => { socket.write(payload) })
  })
}

/**
 * Start a browser with the options the render service uses and let a page try to reach each target
 * by fetch(), by <img> and by navigating to it. What counts is what the browser saw on the wire:
 * an answer written by the proxy carries its Proxy-Status header; one without it came from the target.
 */
async function browser({ launchOptions, targets, control }) {
  const { chromium } = await import('playwright-core')
  const instance = await chromium.launch(launchOptions)
  try {
    const context = await instance.newContext()
    const page = await context.newPage()
    const seen = new Map()
    page.on('response', (response) => {
      const proxyStatus = response.headers()['proxy-status']
      seen.set(response.url(), proxyStatus === undefined ? `REACHED (HTTP ${response.status()})` : `refused by the proxy (${response.status()} ${proxyStatus})`)
    })
    page.on('requestfailed', (request) => {
      seen.set(request.url(), `failed (${request.failure()?.errorText ?? 'unknown'})`)
    })
    // The page itself never leaves the browser: it is answered here.
    const origin = 'http://selftest.neo-browser.example/'
    await page.route(origin, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>self-test</title><body></body>' }))
    await page.goto(origin)
    const inPage = await page.evaluate(async (urls) => {
      const fetched = url => fetch(url, { mode: 'no-cors', signal: AbortSignal.timeout(6000) }).then(() => 'answered', () => 'failed')
      const loaded = url => new Promise((resolve) => {
        const image = new Image()
        image.onload = () => resolve('loaded')
        image.onerror = () => resolve('failed')
        image.src = `${url}${url.includes('?') ? '&' : '?'}img`
      })
      const opened = url => new Promise((resolve) => {
        setTimeout(() => resolve('no answer'), 6000)
        try {
          const socket = new WebSocket(url.replace(/^http/, 'ws'))
          socket.onopen = () => resolve('opened')
          socket.onerror = () => resolve('failed')
        } catch {
          // A URL the browser will not open a socket for.
          resolve('failed')
        }
      })
      return await Promise.all(urls.map(async url => ({ url, fetch: await fetched(url), img: await loaded(url), ws: await opened(url) })))
    }, [...targets, control])
    const results = inPage.map(entry => ({ ...entry, wire: seen.get(entry.url) ?? 'no request seen', wireImg: seen.get(`${entry.url}${entry.url.includes('?') ? '&' : '?'}img`) ?? 'no request seen' }))
    // Navigating the top frame to a target: the last way a page has of asking for it.
    const navigations = []
    for (const url of targets) {
      const visit = await context.newPage()
      const outcome = await visit.goto(url, { timeout: 8000 }).then(
        async (response) => {
          const proxyStatus = await response.headerValue('proxy-status')
          return proxyStatus === null ? `REACHED (HTTP ${response.status()})` : `refused by the proxy (${response.status()} ${proxyStatus})`
        },
        error => `failed (${/net::\w+/.exec(String(error))?.[0] ?? 'error'})`,
      )
      navigations.push({ url, outcome })
      await visit.close()
    }
    return { version: instance.version(), results, navigations }
  } finally {
    await instance.close()
  }
}

/** The processes of this container: the command line and the user and network namespace of each. */
function processes() {
  return readdirSync('/proc').filter(entry => /^[0-9]+$/.test(entry)).flatMap((pid) => {
    try {
      return [{
        pid: Number(pid),
        command: readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim(),
        userNamespace: readlinkSync(`/proc/${pid}/ns/user`),
        netNamespace: readlinkSync(`/proc/${pid}/ns/net`),
      }]
    } catch {
      // The process ended while it was read.
      return []
    }
  })
}

const output = {}
if (input.processes !== undefined) output.processes = processes()
if (input.tcp !== undefined) output.tcp = await pool(input.tcp, 64, tcp)
if (input.names !== undefined) output.names = await pool(input.names, 8, resolveName)
if (input.servers !== undefined) output.servers = await pool(input.servers, 8, askServer)
if (input.udp !== undefined) output.udp = await pool(input.udp, 16, udp)
if (input.proxy !== undefined) output.proxy = await pool(input.proxy, 4, throughProxy)
if (input.browser !== undefined) output.browser = await browser(input.browser)
process.stdout.write(`${JSON.stringify(output)}\n`)
