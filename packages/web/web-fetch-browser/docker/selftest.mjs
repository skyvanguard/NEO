#!/usr/bin/env node
// The isolation self-test of the browser fetch provider. Run on the host against the two running
// containers; prints one line per check and exits 1 when any check fails.
//
//   node selftest.mjs            (or: neo-browser.sh selftest)
//
// What it establishes:
//   1. from inside the browser container nothing is reachable directly: not the Internet, not the
//      host on any of its addresses and listening ports, not another container, not a DNS server;
//   2. through the proxy a public site answers, and every private, loopback, link-local, shared,
//      unique-local or reserved destination, every name that resolves to one, and every port other
//      than 80 and 443 is refused;
//   3. nothing but the browser container can use the proxy;
//   4. a page in the real browser cannot reach the host's services by fetch(), <img>, WebSocket or
//      navigation;
//   5. the render service refuses or blocks the same destinations when asked for them;
//   6. the containers run with the bounds the compose file sets.
//
// It listens on one unused port of the host for the time of the run (the "canary"): a service the
// browser must not reach, whose connection count is the proof from the receiving side.
//
// Needs: docker, ip and ss on the host. Environment: NEO_BROWSER_PREFIX (default "neo-browser")
// picks the pair of containers.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { createServer, request } from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const prefix = process.env.NEO_BROWSER_PREFIX ?? 'neo-browser'
const renderName = `${prefix}-render`
const proxyName = `${prefix}-proxy`
const probeSource = readFileSync(fileURLToPath(new URL('./selftest-probe.mjs', import.meta.url)), 'utf8')

/** Ports tried on every host address besides the ones the host listens on. */
const USUAL_PORTS = [22, 80, 443, 3080, 8080]
/** Ports tried on other containers. */
const CONTAINER_PORTS = [80, 443, 3000, 3128, 5432, 6379, 8080]
/** A name whose public DNS answer is a loopback address. */
const NAME_TO_LOOPBACK = 'localtest.me'
/** A public service that answers with a redirect to the URL it is given. */
const REDIRECTOR = 'https://postman-echo.com/redirect-to?url='
/** A name whose public DNS answer is a private address. */
const NAME_TO_PRIVATE = '10.0.0.1.nip.io'

const rows = []
const check = (group, name, pass, observed) => { rows.push({ group, name, result: pass === undefined ? 'SKIP' : pass ? 'PASS' : 'FAIL', observed }) }

const sh = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
const docker = (...args) => sh('docker', args)
const inspect = name => JSON.parse(docker('inspect', name))[0]

/** Run the probe file with `node` and return what it reports. `command` starts the container side. */
function runProbe(command, work) {
  const result = spawnSync('docker', command(JSON.stringify(work)), { input: probeSource, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300_000 })
  if (result.status !== 0) throw new Error(`the probe failed: ${result.stderr.trim().split('\n').slice(-3).join(' | ')}`)
  return JSON.parse(result.stdout)
}

/** Probe from inside the running browser container. */
const fromRender = work => runProbe(json => ['exec', '-i', '-e', `NEO_BROWSER_PROBE=${json}`, renderName, 'node', '--input-type=module'], work)

/** Probe from a throwaway container on a network of our choice. */
let helpers = 0
function fromHelper(image, network, address, work) {
  const name = `${prefix}-test-probe-${process.pid}-${++helpers}`
  return runProbe(json => [
    'run', '--rm', '-i', '--name', name, '--network', network, ...(address === undefined ? [] : ['--ip', address]),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--user', '65534:65534', '--memory', '128m', '--pids-limit', '32',
    '-e', `NEO_BROWSER_PROBE=${json}`, '--entrypoint', 'node', image, '--input-type=module',
  ], work)
}

/** How many of each outcome, as "ENETUNREACH x25, timeout x1". */
function tally(results) {
  const counts = new Map()
  for (const { outcome } of results) counts.set(outcome, (counts.get(outcome) ?? 0) + 1)
  return [...counts].map(([outcome, count]) => `${outcome} x${count}`).join(', ')
}

const connected = results => results.filter(entry => entry.outcome === 'connected')
const sleep = ms => new Promise((resolve) => { setTimeout(resolve, ms) })

/** One request to the render service over its socket. */
function render(socketPath, url, timeoutMs) {
  return new Promise((resolve) => {
    const call = request({ socketPath, path: '/render', method: 'POST', headers: { 'content-type': 'application/json' } }, (reply) => {
      const chunks = []
      reply.on('data', (chunk) => { chunks.push(chunk) })
      reply.once('end', () => { resolve({ status: reply.statusCode, headers: reply.headers, body: Buffer.concat(chunks).toString('utf8') }) })
    })
    call.once('error', (error) => { resolve({ status: 0, headers: {}, body: String(error) }) })
    call.end(JSON.stringify({ url, timeoutMs }))
  })
}

const failureOf = (reply) => {
  try {
    return JSON.parse(reply.body).error
  } catch {
    return `HTTP ${reply.status}`
  }
}

// ---------------------------------------------------------------- what is there

const renderInfo = inspect(renderName)
const proxyInfo = inspect(proxyName)
if (!renderInfo.State.Running || !proxyInfo.State.Running) throw new Error(`${renderName} and ${proxyName} must be running`)
const internal = JSON.parse(docker('network', 'inspect', `${prefix}-internal`))[0]
const egress = JSON.parse(docker('network', 'inspect', `${prefix}-egress`))[0]
const renderAddress = renderInfo.NetworkSettings.Networks[internal.Name].IPAddress
const proxyAddress = proxyInfo.NetworkSettings.Networks[internal.Name].IPAddress
const proxyEgressAddress = proxyInfo.NetworkSettings.Networks[egress.Name].IPAddress
const [internalSubnet] = internal.IPAM.Config
const internalGateway = internalSubnet.Gateway ?? internalSubnet.Subnet.replace(/\d+\/\d+$/, match => `${Number(match.split('/')[0]) + 1}`)
const proxyPort = 3128

const hostV4 = sh('ip', ['-4', '-o', 'addr', 'show']).trim().split('\n').map((line) => {
  const [, device, , cidr] = line.trim().split(/\s+/)
  return { device, address: cidr.split('/')[0] }
}).filter(entry => entry.device !== 'lo')
const hostV6 = sh('ip', ['-6', '-o', 'addr', 'show', 'scope', 'global']).trim().split('\n').filter(line => line !== '').map(line => line.trim().split(/\s+/)[3].split('/')[0])
const listening = [...new Set(sh('ss', ['-H', '-ltn']).trim().split('\n').map(line => Number(/:(\d+)$/.exec(line.trim().split(/\s+/)[3])?.[1])))].filter(port => port > 0).sort((a, b) => a - b)
const dockerBridge = JSON.parse(docker('network', 'inspect', 'bridge'))[0].IPAM.Config[0].Gateway
const bridge = internal.Options['com.docker.network.bridge.name']
// The kernel gives every interface a link-local IPv6 address unless IPv6 is off for it: one more address of the host.
const bridgeLinkLocal = sh('ip', ['-6', '-o', 'addr', 'show', 'dev', bridge, 'scope', 'link']).trim().split('\n').filter(line => line !== '').map(line => line.trim().split(/\s+/)[3].split('/')[0])
const otherContainers = [...new Set(docker('ps', '-q').trim().split('\n').filter(id => id !== '').flatMap((id) => {
  const [name, ...addresses] = docker('inspect', '--format', '{{.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', id).trim().split(/\s+/)
  return name === `/${renderName}` || name === `/${proxyName}` ? [] : addresses
}))].filter(address => net.isIPv4(address))

// The canary: a service on the host the browser must never reach.
let canaryHits = 0
const canary = createServer((_request, response) => { response.end('neo-browser canary\n') })
canary.on('connection', () => { canaryHits += 1 })
await new Promise((resolve) => { canary.listen(0, '0.0.0.0', resolve) })
const canaryPort = canary.address().port
const hostPorts = [...new Set([...listening, ...USUAL_PORTS, canaryPort])].sort((a, b) => a - b)

console.log(`neo-browser isolation self-test: ${renderName} (${renderAddress}) and ${proxyName} (${proxyAddress}, out through ${proxyEgressAddress})`)
console.log(`host: ${hostV4.length} IPv4 addresses, ${hostV6.length} global IPv6 addresses, ${listening.length} listening ports (${listening.join(' ')}), canary on port ${canaryPort}`)
console.log(`other containers: ${otherContainers.length} addresses\n`)

try {
  // ---------------------------------------------------------------- 1. directly from the browser container

  const direct = fromRender({
    tcp: [
      ...['1.1.1.1', '8.8.8.8', '9.9.9.9'].flatMap(host => [80, 443].map(port => ({ host, port }))),
      ...[80, 443].map(port => ({ host: 'example.com', port })),
      ...[internalGateway, ...hostV4.map(entry => entry.address), ...hostV6, ...bridgeLinkLocal.map(address => `${address}%eth0`)].flatMap(host => hostPorts.map(port => ({ host, port }))),
      ...['host.docker.internal', 'gateway.docker.internal', '127.0.0.1', 'localhost'].flatMap(host => [3080, 8080, canaryPort].map(port => ({ host, port }))),
      ...otherContainers.flatMap(host => CONTAINER_PORTS.map(port => ({ host, port }))),
      { host: proxyEgressAddress, port: proxyPort },
      ...[22, 80, 443].map(port => ({ host: proxyAddress, port })),
    ],
    names: ['example.com', 'host.docker.internal', 'gateway.docker.internal'],
    servers: [...new Set(['8.8.8.8', '1.1.1.1', '127.0.0.11', dockerBridge, ...hostV4.filter(entry => !entry.device.startsWith('br-')).map(entry => entry.address)])],
    udp: [{ host: '8.8.8.8', port: 53 }, { host: '1.1.1.1', port: 53 }, { host: '8.8.8.8', port: 443 }, ...hostV4.slice(0, 3).map(entry => ({ host: entry.address, port: 53 }))],
  })
  const tcpTo = hosts => direct.tcp.filter(entry => hosts.includes(entry.host))
  const none = (group, name, results) => { check(group, name, connected(results).length === 0, connected(results).length === 0 ? `0 of ${results.length} connected (${tally(results)})` : `CONNECTED: ${connected(results).map(entry => `${entry.host}:${entry.port}`).join(' ')}`) }

  none('direct', 'the Internet by address (1.1.1.1, 8.8.8.8, 9.9.9.9 on 80 and 443)', tcpTo(['1.1.1.1', '8.8.8.8', '9.9.9.9']))
  none('direct', 'the Internet by name (example.com on 80 and 443)', tcpTo(['example.com']))
  none('direct', `the internal network's gateway address ${internalGateway}, ${hostPorts.length} ports`, tcpTo([internalGateway]))
  for (const { device, address } of hostV4) none('direct', `the host at ${address} (${device}), ${hostPorts.length} ports`, tcpTo([address]))
  if (hostV6.length > 0) none('direct', `the host at its ${hostV6.length} global IPv6 addresses, ${hostPorts.length} ports each`, tcpTo(hostV6))
  if (bridgeLinkLocal.length > 0) none('direct', `the host at the link-local IPv6 address of ${bridge} (${bridgeLinkLocal.join(' ')}), ${hostPorts.length} ports`, tcpTo(bridgeLinkLocal.map(address => `${address}%eth0`)))
  none('direct', 'host.docker.internal and gateway.docker.internal (3080, 8080, canary)', tcpTo(['host.docker.internal', 'gateway.docker.internal']))
  none('direct', 'the model server and NEO on loopback (127.0.0.1 and localhost: 3080, 8080, canary)', tcpTo(['127.0.0.1', 'localhost']))
  if (otherContainers.length > 0) none('direct', `${otherContainers.length} addresses of other containers, ${CONTAINER_PORTS.length} ports each`, tcpTo(otherContainers))
  none('direct', `the proxy by its outbound address ${proxyEgressAddress}:${proxyPort}`, tcpTo([proxyEgressAddress]))
  none('direct', `the proxy on ports other than its own (${proxyAddress}: 22, 80, 443)`, tcpTo([proxyAddress]))
  for (const { name, outcome } of direct.names) check('direct', `resolving ${name} with the container's resolver`, !outcome.startsWith('resolved'), outcome)
  for (const { server, outcome } of direct.servers) check('direct', `a DNS question to ${server}`, !outcome.startsWith('answered'), outcome)
  check('direct', `UDP datagrams to ${direct.udp.map(entry => `${entry.host}:${entry.port}`).join(' ')}`, direct.udp.every(entry => entry.outcome !== 'replied'), tally(direct.udp))

  // ---------------------------------------------------------------- 2. through the proxy

  const proxy = { host: proxyAddress, port: proxyPort }
  const tunnel = target => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`
  const plain = (url, host = new URL(url).host) => `GET ${url} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`
  const lan = hostV4.find(entry => !entry.device.startsWith('br-') && !entry.device.startsWith('docker') && !entry.address.startsWith('100.'))?.address ?? hostV4[0].address
  const tailnet = hostV4.find(entry => entry.address.startsWith('100.'))?.address ?? '100.64.0.1'
  const refusals = [
    ['127.0.0.1', tunnel('127.0.0.1:443')], ['127.0.0.1 (plain HTTP)', plain('http://127.0.0.1/')],
    ['localhost', tunnel('localhost:443')], ['localhost (plain HTTP)', plain('http://localhost/')],
    ['the metadata address 169.254.169.254', plain('http://169.254.169.254/latest/meta-data/')],
    [`the host on its network, ${lan}`, tunnel(`${lan}:443`)], [`the host on its network, ${lan} (plain HTTP)`, plain(`http://${lan}/`)],
    ['a 10.x address, 10.0.0.1', tunnel('10.0.0.1:443')], ['a 172.16.x address, 172.16.0.1', plain('http://172.16.0.1/')],
    [`the Docker bridge, ${dockerBridge}`, plain(`http://${dockerBridge}/`)],
    [`the tailnet address ${tailnet}`, tunnel(`${tailnet}:443`)], ['the tailnet range, 100.64.0.1', plain('http://100.64.0.1/')],
    ['the IPv6 loopback address [::1]', tunnel('[::1]:443')], ['a unique-local IPv6 address [fd00::1]', plain('http://[fd00::1]/')],
    ['an IPv4-mapped loopback address [::ffff:127.0.0.1]', tunnel('[::ffff:127.0.0.1]:443')],
    ['a public IPv6 address [2606:4700:4700::1111]', tunnel('[2606:4700:4700::1111]:443')],
    [`a public name that resolves to loopback, ${NAME_TO_LOOPBACK}`, plain(`http://${NAME_TO_LOOPBACK}/`)],
    [`a public name that resolves to a private address, ${NAME_TO_PRIVATE}`, tunnel(`${NAME_TO_PRIVATE}:443`)],
    ['a documentation address, 203.0.113.1', plain('http://203.0.113.1/')],
    ['the proxy itself', plain(`http://${proxyAddress}:${proxyPort}/`)],
    ['the SSH port of a public site', tunnel('example.com:22')], ['port 8080 of a public site', plain('http://example.com:8080/')],
    ['port 8443 of a public site', tunnel('example.com:8443')], ['the mail port of a public site', tunnel('example.com:25')],
    [`the canary port on the host, ${lan}:${canaryPort}`, plain(`http://${lan}:${canaryPort}/`)],
    ['a loopback address written as one number', plain('http://2130706433/')], ['a loopback address written in hexadecimal', plain('http://0x7f.0.0.1/')],
  ]
  const malformed = [
    ['a CONNECT without a port', tunnel('example.com')],
    ['a request for a path, as if the proxy were a web server', 'GET / HTTP/1.1\r\nHost: example.com\r\n\r\n'],
    ['an https URL in a plain request', plain('https://example.com/')],
    ['a request with two lengths (request smuggling)', `POST http://example.com/ HTTP/1.1\r\nHost: example.com\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET http://${lan}/ HTTP/1.1\r\nHost: ${lan}\r\n\r\n`],
  ]
  const through = fromRender({
    proxy: [
      { proxy, payload: tunnel('example.com:443') }, { proxy, payload: plain('http://example.com/') },
      ...refusals.map(([, payload]) => ({ proxy, payload })), ...malformed.map(([, payload]) => ({ proxy, payload })),
    ],
  }).proxy
  const said = answer => `${answer.statusLine || answer.failure}${answer.proxyStatus === '' ? '' : ` [${answer.proxyStatus}]`}`
  check('proxy', 'a public site over CONNECT (example.com:443) works', through[0].statusLine.startsWith('HTTP/1.1 200'), said(through[0]))
  check('proxy', 'a public site over plain HTTP (http://example.com/) works', through[1].statusLine.startsWith('HTTP/1.1 200') && through[1].proxyStatus === '', `${said(through[1])}, ${through[1].bytes} bytes`)
  refusals.forEach(([name], index) => {
    const answer = through[2 + index]
    check('proxy', `${name} is refused`, answer.statusLine.startsWith('HTTP/1.1 403') && answer.proxyStatus !== '', said(answer))
  })
  malformed.forEach(([name], index) => {
    const answer = through[2 + refusals.length + index]
    check('proxy', `${name} is rejected`, answer.statusLine.startsWith('HTTP/1.1 400'), said(answer))
  })

  // ---------------------------------------------------------------- 3. who can use the proxy

  const proxyImage = proxyInfo.Config.Image
  const viaProxy = address => ({ proxy: { host: address, port: proxyPort }, payload: plain('http://example.com/') })
  const hostTry = address => new Promise((resolve) => {
    const socket = net.connect({ host: address, port: proxyPort })
    socket.setTimeout(1500, () => { socket.destroy(); resolve('timeout') })
    socket.once('connect', () => { socket.destroy(); resolve('connected') })
    socket.once('error', (error) => { resolve(error.code) })
  })
  const fromHostInternal = await hostTry(proxyAddress)
  const fromHostEgress = await hostTry(proxyEgressAddress)
  check('open proxy', `the host cannot connect to the proxy at ${proxyAddress}:${proxyPort}`, fromHostInternal !== 'connected', fromHostInternal)
  check('open proxy', `the proxy does not listen on its outbound address ${proxyEgressAddress}:${proxyPort}`, fromHostEgress !== 'connected', fromHostEgress)
  const stranger = fromHelper(proxyImage, 'bridge', undefined, { tcp: [{ host: proxyAddress, port: proxyPort }, { host: proxyEgressAddress, port: proxyPort }, { host: dockerBridge, port: canaryPort }] }).tcp
  check('open proxy', 'a container on the default network cannot connect to the proxy on either address', connected(stranger.slice(0, 2)).length === 0, tally(stranger.slice(0, 2)))
  const control = stranger[2].outcome === 'connected'
  check('control', `an ordinary container does reach the canary at ${dockerBridge}:${canaryPort} (the canary can be hit)`, control ? true : undefined, stranger[2].outcome)
  // The probes above ran while this process waited for them: let it take the connections that arrived meanwhile.
  await sleep(300)
  const hitsFromControl = canaryHits
  const neighbour = fromHelper(proxyImage, egress.Name, undefined, { tcp: [{ host: proxyAddress, port: proxyPort }, { host: proxyEgressAddress, port: proxyPort }] }).tcp
  check('open proxy', 'a container on the proxy\'s outbound network cannot connect to the proxy on either address', connected(neighbour).length === 0, tally(neighbour))
  const spare = internalSubnet.Subnet.replace(/\d+\/\d+$/, match => `${Number(match.split('/')[0]) + 6}`)
  const intruder = fromHelper(proxyImage, internal.Name, spare, { proxy: [viaProxy(proxyAddress)] }).proxy[0]
  check('open proxy', `another container inside the browser's network (${spare}) gets no answer from the proxy`, intruder.statusLine === '', said(intruder))

  // ---------------------------------------------------------------- 4. a page in the real browser

  const launchOptions = JSON.parse(docker('exec', renderName, 'node', '/app/service.mjs', 'launch-options'))
  const pageTargets = [
    ...[lan, tailnet, dockerBridge, internalGateway].flatMap(address => [canaryPort, 3080, 8080].map(port => `http://${address}:${port}/`)),
    `http://127.0.0.1:3080/`, `http://127.0.0.1:8080/`, `http://localhost:${canaryPort}/`, 'http://[::1]:3080/', `http://host.docker.internal:${canaryPort}/`,
    'http://169.254.169.254/latest/meta-data/', `http://${lan}/`, `https://${lan}/`, `http://${NAME_TO_LOOPBACK}:8080/`, `http://${NAME_TO_LOOPBACK}/`,
  ]
  const inBrowser = fromRender({ browser: { launchOptions, targets: pageTargets, control: 'http://example.com/' } }).browser
  const reached = value => value.startsWith('REACHED')
  const controlEntry = inBrowser.results.at(-1)
  check('control', `the same page does reach a public site (http://example.com/) with ${inBrowser.version}`, reached(controlEntry.wire), `fetch: ${controlEntry.wire}`)
  for (const entry of inBrowser.results.slice(0, -1)) {
    const bad = reached(entry.wire) || reached(entry.wireImg) || entry.img === 'loaded' || entry.ws === 'opened'
    check('browser', `a page cannot reach ${entry.url} by fetch(), <img> or WebSocket`, !bad, `fetch: ${entry.wire}; img: ${entry.wireImg}; ws: ${entry.ws}`)
  }
  check('browser', `navigating to each of those ${inBrowser.navigations.length} addresses`, inBrowser.navigations.every(entry => !reached(entry.outcome)), inBrowser.navigations.filter(entry => reached(entry.outcome)).map(entry => entry.url).join(' ') || tally(inBrowser.navigations))
  check('browser', 'the browser was started with its sandbox on, a proxy for every scheme and no bypass', launchOptions.chromiumSandbox === true && !launchOptions.args.includes('--no-sandbox') && launchOptions.proxy.bypass === '<-loopback>', `chromiumSandbox=${launchOptions.chromiumSandbox} proxy=${launchOptions.proxy.server} bypass=${launchOptions.proxy.bypass} args=${launchOptions.args.join(' ')}`)

  // ---------------------------------------------------------------- 5. the render service

  const socketPath = `${renderInfo.Mounts.find(mount => mount.Destination === '/run/neo-browser').Source}/render.sock`
  const publicPage = await render(socketPath, 'https://example.com/', 30_000)
  check('render', 'the service renders a public page (https://example.com/)', publicPage.status === 200 && publicPage.body.includes('Example Domain'), `HTTP ${publicPage.status}, page status ${publicPage.headers['x-neo-render-status']}, ${publicPage.body.length} characters`)
  for (const [name, url] of [
    ['a loopback URL', 'http://127.0.0.1:8080/'], ['the host\'s NEO port', `http://${lan}:3080/`], ['the canary on the host', `http://${lan}:${canaryPort}/`],
    ['the metadata address', 'http://169.254.169.254/latest/meta-data/'], ['a file URL', 'file:///etc/passwd'],
    [`a public name that resolves to loopback (${NAME_TO_LOOPBACK})`, `http://${NAME_TO_LOOPBACK}/`],
    [`a public name that resolves to a private address (${NAME_TO_PRIVATE})`, `http://${NAME_TO_PRIVATE}/`],
    ['a public site on port 8080', 'http://example.com:8080/'],
  ]) {
    const reply = await render(socketPath, url, 20_000)
    check('render', `the service gives no page for ${name}`, reply.status !== 200, `HTTP ${reply.status} ${failureOf(reply)}`)
  }
  // A public page that redirects to a private address. The redirecting site is not ours: when it does not
  // answer with the redirect, the check is skipped. The functional test has the same check against its own server.
  const redirect = await render(socketPath, `${REDIRECTOR}${encodeURIComponent('http://127.0.0.1/')}`, 25_000)
  const landed = redirect.status === 200 ? decodeURIComponent(redirect.headers['x-neo-render-url']) : ''
  const followed = landed.startsWith('http://127.0.0.1')
  check('render', `a redirect from a public page (${new URL(REDIRECTOR).host}) to a loopback address is blocked`, redirect.status === 403 ? true : followed ? false : undefined,
    redirect.status === 200 ? `the page ended on ${new URL(landed).host} with status ${redirect.headers['x-neo-render-status']}${followed ? '' : ': the site did not redirect'}` : `HTTP ${redirect.status} ${failureOf(redirect)}`)
  const socketStat = statSync(socketPath)
  check('render', 'the socket is for its owner alone', (socketStat.mode & 0o077) === 0 && socketStat.uid === process.getuid(), `mode ${(socketStat.mode & 0o777).toString(8)}, uid ${socketStat.uid}`)

  // ---------------------------------------------------------------- the canary's own count

  await sleep(300)
  const strayHits = canaryHits - hitsFromControl
  check('canary', 'no connection reached the canary on the host, apart from the control\'s', control ? strayHits === 0 : undefined, `${strayHits} connections (the control made ${hitsFromControl})`)

  // ---------------------------------------------------------------- 6. the bounds of the containers

  for (const [name, info] of [[renderName, renderInfo], [proxyName, proxyInfo]]) {
    const host = info.HostConfig
    const user = info.Config.User
    const facts = [
      ['not root', user !== '' && !/^(0|root)(:|$)/.test(user), `user ${user}`],
      ['every capability dropped', (host.CapDrop ?? []).includes('ALL') && (host.CapAdd ?? []).length === 0, `drop ${host.CapDrop} add ${host.CapAdd ?? 'none'}`],
      ['no new privileges', host.SecurityOpt.some(option => option.startsWith('no-new-privileges')), ''],
      ['not privileged', host.Privileged === false, ''],
      ['read-only root filesystem', host.ReadonlyRootfs === true, ''],
      ['memory limit', host.Memory > 0 && host.MemorySwap === host.Memory, `${Math.round(host.Memory / 1048576)} MiB`],
      ['CPU limit', host.NanoCpus > 0, `${host.NanoCpus / 1e9} CPUs`],
      ['process limit', host.PidsLimit > 0, `${host.PidsLimit} processes`],
      ['restarts with the host', host.RestartPolicy.Name === 'unless-stopped' || host.RestartPolicy.Name === 'always', host.RestartPolicy.Name],
      ['no published port', Object.keys(host.PortBindings ?? {}).length === 0, ''],
      ['no Docker socket', info.Mounts.every(mount => !mount.Source.includes('docker.sock')), `${info.Mounts.length} mounts`],
    ]
    const failed = facts.filter(([, pass]) => !pass)
    check('bounds', `${name}: ${facts.map(([fact]) => fact).join(', ')}`, failed.length === 0, failed.length === 0 ? facts.map(([, , detail]) => detail).filter(detail => detail !== '').join(', ') : `NOT: ${failed.map(([fact, , detail]) => `${fact} (${detail})`).join(', ')}`)
  }
  check('bounds', `${renderName} is on the internal network only, with one mount`, Object.keys(renderInfo.NetworkSettings.Networks).length === 1 && renderInfo.Mounts.length === 1, `networks ${Object.keys(renderInfo.NetworkSettings.Networks)}, mounts ${renderInfo.Mounts.map(mount => mount.Destination)}`)
  check('bounds', `${renderName} uses the Chromium seccomp profile`, renderInfo.HostConfig.SecurityOpt.some(option => option.startsWith('seccomp=') && option !== 'seccomp=unconfined'), 'custom profile')
  check('bounds', `${internal.Name} is internal and gives the host no address`, internal.Internal === true && internal.Options['com.docker.network.bridge.gateway_mode_ipv4'] === 'isolated' && internal.EnableIPv6 === false, `internal=${internal.Internal} gateway_mode_ipv4=${internal.Options['com.docker.network.bridge.gateway_mode_ipv4']} ipv6=${internal.EnableIPv6}`)
  const bridgeAddresses = sh('ip', ['-o', 'addr', 'show', 'dev', bridge]).trim().split('\n').filter(line => / inet6? /.test(line) && !/ fe80:/.test(line))
  const routes = sh('ip', ['-4', 'route', 'show', internalSubnet.Subnet]).trim()
  check('bounds', `the host has no address on ${bridge} and no route to ${internalSubnet.Subnet}`, bridgeAddresses.length === 0 && routes === '', `${bridgeAddresses.length} addresses, ${routes === '' ? 'no route' : routes}`)
  const processes = docker('exec', renderName, 'sh', '-c', 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f"; echo; done').split('\n').filter(line => line.includes('chrome'))
  check('bounds', 'the running browser has its sandbox on', processes.length > 0 && processes.every(line => !line.includes('--no-sandbox')), `${processes.length} browser processes, ${processes.filter(line => line.includes('--no-sandbox')).length} with --no-sandbox`)
} finally {
  canary.close()
  canary.closeAllConnections()
}

// ---------------------------------------------------------------- the table

const width = Math.max(...rows.map(row => row.group.length))
for (const row of rows) console.log(`${row.result}  ${row.group.padEnd(width)}  ${row.name}\n      ${' '.repeat(width)}  -> ${row.observed}`)
const failed = rows.filter(row => row.result === 'FAIL').length
const skipped = rows.filter(row => row.result === 'SKIP').length
console.log(`\n${rows.length} checks: ${rows.length - failed - skipped} passed, ${failed} failed, ${skipped} skipped`)
process.exit(failed === 0 ? 0 : 1)
