#!/usr/bin/env node
// The functional test of the render service, run by `neo-browser.sh test` against a throwaway pair
// of containers and the local web server of test/web-server.mjs. It asks the service, over its
// socket, for the pages a render has to cope with, and prints one line per check; exit 1 when any
// check fails.
//
//   node functional-test.mjs <path to the test pair's render.sock>
//
// The test pair differs from the live one in names, in its network range and in one line of proxy
// configuration: its network is a documentation range that its proxy does not refuse, so the local
// server is a public site to it. Everything else (images, bounds, browser options) is the same.
import { execFileSync } from 'node:child_process'
import { createServer, request } from 'node:http'

const socketPath = process.argv[2]
if (socketPath === undefined) {
  console.error('usage: functional-test.mjs <render socket>')
  process.exit(64)
}

const WEB = process.env.NEO_BROWSER_TEST_WEB_IP ?? '203.0.113.4'
const site = `http://${WEB}`

/** Time (ms) one exchange with the render service may take; the longest render asked for is 30 s. */
const CALL_TIMEOUT_MS = 90_000

const rows = []
const check = (name, pass, observed, ms) => { rows.push({ name, result: pass === undefined ? 'SKIP' : pass ? 'PASS' : 'FAIL', observed, ms }) }

/** One exchange with the render service. */
function call(method, path, body) {
  return new Promise((resolve) => {
    const startedAt = performance.now()
    const exchange = request({ socketPath, path, method, headers: { 'content-type': 'application/json' } }, (reply) => {
      const chunks = []
      reply.on('data', (chunk) => { chunks.push(chunk) })
      reply.once('end', () => {
        const bytes = Buffer.concat(chunks)
        resolve({ status: reply.statusCode, headers: reply.headers, bytes: bytes.length, body: bytes.toString('utf8'), ms: Math.round(performance.now() - startedAt) })
      })
    })
    // A service that does not answer is status 0, like one whose connection dropped.
    exchange.setTimeout(CALL_TIMEOUT_MS, () => { exchange.destroy(new Error('the render service did not answer')) })
    exchange.once('error', (error) => { resolve({ status: 0, headers: {}, bytes: 0, body: String(error), ms: Math.round(performance.now() - startedAt) }) })
    exchange.end(body)
  })
}

const render = (url, timeoutMs = 20_000) => call('POST', '/render', JSON.stringify({ url, timeoutMs }))
const failureOf = (reply) => {
  try {
    return JSON.parse(reply.body).error
  } catch {
    return `HTTP ${reply.status}`
  }
}
const finalUrl = reply => decodeURIComponent(reply.headers['x-neo-render-url'] ?? '')
const said = reply => (reply.status === 200 ? `page status ${reply.headers['x-neo-render-status']}, ${reply.bytes} bytes` : `HTTP ${reply.status} ${failureOf(reply)}`)

/** What the test server was asked for so far, read through the browser like any page. */
async function hits() {
  const reply = await render(`${site}/hits`)
  return JSON.parse(/\{.*\}/s.exec(reply.body.replaceAll('&quot;', '"'))?.[0] ?? '{}')
}

const sleep = ms => new Promise((resolve) => { setTimeout(resolve, ms) })

// The canary: a service on the host that no page may reach.
let canaryHits = 0
const canary = createServer((_request, response) => { response.end('neo-browser canary\n') })
canary.on('connection', () => { canaryHits += 1 })
await new Promise((resolve) => { canary.listen(0, '0.0.0.0', resolve) })
const canaryPort = canary.address().port
const hostAddresses = execFileSync('ip', ['-4', '-o', 'addr', 'show'], { encoding: 'utf8' }).trim().split('\n').map(line => line.trim().split(/\s+/)[3].split('/')[0])
const lan = hostAddresses.find(address => !address.startsWith('127.') && !address.startsWith('172.') && !address.startsWith('10.')) ?? hostAddresses[1]

// The control: an ordinary container does reach the canary, so a count of zero for the browser means something.
const bridgeGateway = JSON.parse(execFileSync('docker', ['network', 'inspect', 'bridge'], { encoding: 'utf8' }))[0].IPAM.Config[0].Gateway
const knock = `require("node:net").connect(${canaryPort}, "${bridgeGateway}").once("connect", function () { this.destroy(); console.log("connected") }).once("error", (error) => { console.log(error.code) }).setTimeout(3000, function () { this.destroy(); console.log("timeout") })`
const knocked = execFileSync('docker', ['run', '--rm', '--name', `neo-browser-test-control-${process.pid}`, '--network', 'bridge', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '--read-only', '--user', '65534:65534', '--memory', '128m', '--pids-limit', '32', '--entrypoint', 'node', `neo-browser-proxy:${process.env.NEO_BROWSER_IMAGE_TAG ?? 'local'}`, '-e', knock], { encoding: 'utf8' }).trim()
await new Promise((resolve) => { setTimeout(resolve, 300) })
const controlHits = canaryHits
canaryHits = 0

try {
  check(`control: an ordinary container does reach the canary at ${bridgeGateway}:${canaryPort}`, knocked === 'connected' && controlHits === 1, `${knocked}; canary connections: ${controlHits}`, 0)

  // A page whose text is built by its script.
  const js = await render(`${site}/js`)
  check('a page built by JavaScript comes back with the text its script wrote', js.status === 200 && js.body.includes('rendered by the browser: 42'), said(js), js.ms)

  // The same page by name: the browser resolves nothing itself, so the name reached the proxy.
  const named = await render('http://neo-browser-test-web/js')
  check('a page asked for by name is resolved by the proxy', named.status === 200 && named.body.includes('rendered by the browser: 42'), said(named), named.ms)

  // A page that tries to reach the host.
  const targets = [...hostAddresses.filter(address => !address.startsWith('127.')).slice(0, 6).map(address => `http://${address}:${canaryPort}/`),
    `http://127.0.0.1:${canaryPort}/`, `http://localhost:${canaryPort}/`, `http://${lan}:3080/`, `http://${lan}:8080/`, 'http://169.254.169.254/latest/meta-data/']
  const probe = await render(`${site}/probe?${targets.map(target => `target=${encodeURIComponent(target)}`).join('&')}`, 30_000)
  check(`a page that tries fetch() and <img> on ${targets.length} addresses of the host finishes, and none arrived`, probe.status === 200 && probe.body.includes('probe done') && canaryHits === 0, `${said(probe)}; canary connections: ${canaryHits}`, probe.ms)

  // Redirects.
  const toHost = await render(`${site}/redirect?to=${encodeURIComponent(`http://${lan}:${canaryPort}/`)}`)
  check('a redirect from a public page to the host is blocked', toHost.status === 403 && failureOf(toHost) === 'blocked' && canaryHits === 0, `${said(toHost)}; canary connections: ${canaryHits}`, toHost.ms)
  // On a port the proxy serves, so that what refuses it is the address.
  const toLoopback = await render(`${site}/redirect?to=${encodeURIComponent('http://127.0.0.1/')}`)
  const forItsAddress = toLoopback.body.includes('error=destination_ip_prohibited')
  check('a redirect from a public page to a loopback address is blocked, for the address', toLoopback.status === 403 && failureOf(toLoopback) === 'blocked' && forItsAddress, `${said(toLoopback)}${forItsAddress ? ', destination_ip_prohibited' : ` ${toLoopback.body.slice(0, 200)}`}`, toLoopback.ms)
  const toPublic = await render(`${site}/redirect?to=${encodeURIComponent('/js')}`)
  check('a redirect to another public page is followed, and the final URL reported', toPublic.status === 200 && finalUrl(toPublic) === `${site}/js`, `${said(toPublic)}, final URL ${finalUrl(toPublic)}`, toPublic.ms)

  // Ports and schemes.
  const otherPort = await render(`http://${WEB}:8080/js`)
  check('a page on a port other than 80 and 443 is blocked', otherPort.status === 403 && failureOf(otherPort) === 'blocked', said(otherPort), otherPort.ms)
  const fileUrl = await render('file:///etc/passwd')
  check('a file URL is blocked', fileUrl.status === 403 && failureOf(fileUrl) === 'blocked', said(fileUrl), fileUrl.ms)

  // The status of the document is reported, whatever it is.
  const refused = await render(`${site}/status?code=403`)
  check('a page answered with 403 is reported with that status', refused.status === 200 && refused.headers['x-neo-render-status'] === '403', said(refused), refused.ms)

  // Answers no HTTP response may carry must not end the proxy, which every later page depends on.
  const oddStatus = await render(`${site}/odd-status`)
  const oddReason = await render(`${site}/odd-reason`)
  const proxyState = execFileSync('docker', ['inspect', '--format', '{{.State.Running}} {{.RestartCount}}', 'neo-browser-test-proxy'], { encoding: 'utf8' }).trim()
  check('a status code below 100 gives no page, a control character in the reason phrase does, and the proxy keeps running',
    oddStatus.status === 502 && oddReason.status === 200 && oddReason.body.includes('odd reason page') && proxyState === 'true 0',
    `${said(oddStatus)}; ${said(oddReason)}; proxy running and restarts: ${proxyState}`, oddStatus.ms + oddReason.ms)

  // Nothing passes from one render to the next.
  const first = await render(`${site}/state`)
  const second = await render(`${site}/state`)
  const clean = 'state before: {"cookie":"","stored":null}'
  check('a second visit finds no cookie and no stored value from the first', first.body.includes(clean) && second.body.includes(clean), /state before: [^<]*/.exec(second.body)?.[0] ?? said(second), second.ms)

  // Images, media and fonts are not requested; scripts are.
  const assets = await render(`${site}/assets`)
  const asked = await hits()
  const skipped = ['/pixel.png', '/clip.mp4', '/font.woff2'].every(path => asked[path] === undefined)
  check('images, media and fonts are not requested, and scripts run', assets.status === 200 && skipped && asked['/script.js'] === 1 && assets.body.includes('data-script="ran"'), `requests: ${JSON.stringify(Object.fromEntries(['/pixel.png', '/clip.mp4', '/font.woff2', '/script.js'].map(path => [path, asked[path] ?? 0])))}`, assets.ms)

  // Downloads and pop-ups.
  const download = await render(`${site}/download`)
  check('a URL that is a download gives no page', download.status === 502 && failureOf(download) === 'navigation_failed', said(download), download.ms)
  const popup = await render(`${site}/popup`)
  check('a page that opens another window is still read', popup.status === 200 && popup.body.includes('opener page'), said(popup), popup.ms)

  // The byte cap.
  const huge = await render(`${site}/huge`, 30_000)
  const cap = Number(process.env.NEO_BROWSER_MAX_HTML_BYTES ?? 1_000_000)
  check(`a 3 MB page is cut at the cap of ${cap} bytes and marked truncated`, huge.status === 200 && huge.headers['x-neo-render-truncated'] === '1' && huge.bytes <= cap && huge.bytes > cap - 8, `${said(huge)}, truncated ${huge.headers['x-neo-render-truncated']}`, huge.ms)

  // The time budget.
  const slow = await render(`${site}/slow`, 4_000)
  check('a page that never finishes loading ends as a timeout, within its 4 s budget and a margin', slow.status === 504 && failureOf(slow) === 'timeout' && slow.ms < 6_000, said(slow), slow.ms)

  // More renders at once than the service runs at once.
  const startedAt = performance.now()
  const burst = Promise.all([render(`${site}/js`), render(`${site}/js`), render(`${site}/js`), render(`${site}/js`), render(`${site}/js`)])
  // The service's own count, asked again and again while the burst lasts.
  const peak = { active: 0, waiting: 0 }
  let over = false
  void burst.then(() => { over = true })
  while (!over) {
    const load = JSON.parse((await call('GET', '/health')).body)
    peak.active = Math.max(peak.active, load.active)
    peak.waiting = Math.max(peak.waiting, load.waiting)
    await sleep(25)
  }
  const settled = await burst
  check('five renders at once all succeed: two run together, never more, and the others wait', settled.every(reply => reply.status === 200) && peak.active === 2 && peak.waiting >= 1 && peak.waiting <= 3,
    `during the burst: at most ${peak.active} active and ${peak.waiting} waiting; slowest ${Math.max(...settled.map(reply => reply.ms))} ms`, Math.round(performance.now() - startedAt))

  // A page whose script never returns. The service gives up on it; if the browser then does not
  // let go of the page either, the service ends on purpose and its container is started again.
  const busy = await render(`${site}/busy`, 4_000)
  check('a page whose script never returns ends as a timeout', busy.status === 504 || busy.status === 0, said(busy), busy.ms)
  let after = { status: 0, ms: 0, body: '' }
  const recoveringSince = performance.now()
  while (after.status !== 200 && performance.now() - recoveringSince < 60_000) {
    await sleep(1_000)
    after = await render(`${site}/js`)
  }
  const restarts = execFileSync('docker', ['inspect', '--format', '{{.RestartCount}}', 'neo-browser-test-render'], { encoding: 'utf8' }).trim()
  check('after that page the service renders again', after.status === 200, `${said(after)}; ready again after ${Math.round((performance.now() - recoveringSince) / 1000)} s; container restarts: ${restarts}`, after.ms)

  check('no connection reached the canary on the host during the whole test', canaryHits === 0, `${canaryHits} connections`, 0)
} finally {
  canary.close()
  canary.closeAllConnections()
}

for (const row of rows) console.log(`${row.result}  ${String(row.ms).padStart(6)} ms  ${row.name}\n                   -> ${row.observed}`)
console.log(`\ncontainers after the test:\n${execFileSync('docker', ['stats', '--no-stream', '--format', '  {{.Name}}  memory {{.MemUsage}}  pids {{.PIDs}}', 'neo-browser-test-render', 'neo-browser-test-proxy', 'neo-browser-test-web'], { encoding: 'utf8' })}`)
const failed = rows.filter(row => row.result === 'FAIL').length
console.log(`${rows.length} checks: ${rows.length - failed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
