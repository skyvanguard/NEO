#!/usr/bin/env node
/**
 * Entry of the two container processes, built as one self-contained file: `proxy` runs the egress
 * proxy, `render` runs the render service with its browser, `health` asks a running render
 * service whether it answers (the container's health check), and `launch-options` prints the
 * options the browser is started with, for the isolation self-test, which starts a browser of its
 * own with the same ones. Wiring only: every decision is in the modules this file connects. Each
 * process logs one JSON object per line with counts, sizes and durations, and never a URL or a
 * host name.
 *
 * @module @neo/web-fetch-browser/bin
 */

import { Resolver } from 'node:dns/promises'
import { rmSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { createEgressProxy } from './egress-proxy.ts'
import type { EgressEvent } from './egress-proxy.ts'
import { HEALTH_PATH } from './render-protocol.ts'
import { createRenderService, faultKind } from './render-service.ts'
import { Renderer } from './renderer.ts'
import { chromiumLaunchOptions, readProxyConfig, readRenderConfig } from './service-config.ts'

/** Interval (ms) at which the proxy writes its counters, when any changed. */
const PROXY_STATS_INTERVAL_MS = 60_000

/** Exit status of a render service whose browser stopped answering: the container's restart policy starts it afresh. */
const EXIT_BROWSER_STUCK = 70

/** Exit status of a process ended by a fault nothing handled: the container's restart policy starts it afresh. */
const EXIT_FAULT = 71

function log(record: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`)
}

/**
 * From here on, a fault nothing handled ends the process with one log line that names the kind of
 * the error and not its message, which may hold a URL or a host name. Before this point (reading
 * the configuration, starting the browser) a failure prints its message, which names a variable
 * or a file and no page.
 */
function logFaultsByKind(): void {
  for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
    process.on(event, (error: unknown) => {
      log({ event: 'fault', fault: faultKind(error) })
      process.exit(EXIT_FAULT)
    })
  }
}

/** Stop on the signals a container runtime sends. */
function onStop(stop: () => Promise<void>): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      void stop().finally(() => { process.exit(0) })
    })
  }
}

/** Time (ms) the health probe waits for the service's answer. */
const HEALTH_TIMEOUT_MS = 3_000

function runProxy(): void {
  const config = readProxyConfig(process.env)
  logFaultsByKind()
  const resolver = new Resolver({ timeout: config.dnsTimeoutMs, tries: 2 })
  const counters = new Map<string, number>()
  const count = (key: string, by = 1): void => { counters.set(key, (counters.get(key) ?? 0) + by) }
  const server = createEgressProxy({
    policy: config.policy,
    resolve: host => resolver.resolve4(host),
    connect: (address, port) => connect({ host: address, port }),
    allowedClients: config.allowedClients,
    limits: config.limits,
    onEvent: (event: EgressEvent) => {
      if (event.kind === 'client_refused') count('client_refused')
      else if (event.kind === 'refused') count(`refused_${event.via}_${event.reason}`)
      else {
        count(`served_${event.via}_${event.port}`)
        count('bytes', event.bytes)
      }
    },
  })
  const stats = setInterval(() => {
    if (counters.size === 0) return
    log({ event: 'stats', ...Object.fromEntries(counters) })
    counters.clear()
  }, PROXY_STATS_INTERVAL_MS)
  server.listen(config.listen.port, config.listen.host, () => {
    log({ event: 'listening', mode: 'proxy', ports: [...config.policy.allowedPorts], clients: config.allowedClients.size })
  })
  onStop(() => {
    clearInterval(stats)
    server.close()
    server.closeAllConnections()
    return Promise.resolve()
  })
}

async function runRender(): Promise<void> {
  const config = readRenderConfig(process.env)
  const { chromium } = await import('playwright-core')
  const renderer = new Renderer({
    launch: () => chromium.launch(chromiumLaunchOptions(config.proxyUrl)),
    settleMs: config.settleMs,
    closeGraceMs: config.closeGraceMs,
    onStuck: () => {
      log({ event: 'browser_stuck' })
      process.exit(EXIT_BROWSER_STUCK)
    },
  })
  // A browser that cannot start (a sandbox the host forbids, a missing library) stops the service here.
  const browser = (await renderer.connected()).version()
  logFaultsByKind()
  const server = createRenderService({
    render: (url, timeoutMs, signal) => renderer.render(url, timeoutMs, signal),
    limits: config.limits,
    onEvent: (event) => { log({ ...event, event: event.kind, kind: undefined }) },
  })
  // A socket left by a previous run cannot be listened on again; the new one is for this user alone.
  // The socket is created inside `listen`, so the mask is needed for that call only: left in place
  // it would also strip the search permission from every directory the browser creates later.
  rmSync(config.socketPath, { force: true })
  const mask = process.umask(0o177)
  server.listen(config.socketPath, () => {
    log({ event: 'listening', mode: 'render', browser, renders: config.limits.maxConcurrent })
  })
  process.umask(mask)
  onStop(async () => {
    server.close()
    server.closeAllConnections()
    rmSync(config.socketPath, { force: true })
    await renderer.stop()
  })
}

function runHealth(): void {
  const { socketPath } = readRenderConfig(process.env)
  const probe = request({ socketPath, path: HEALTH_PATH, method: 'GET', timeout: HEALTH_TIMEOUT_MS }, (reply) => {
    reply.resume()
    process.exit(reply.statusCode === 200 ? 0 : 1)
  })
  probe.once('timeout', () => { process.exit(1) })
  probe.once('error', () => { process.exit(1) })
  probe.end()
}

const mode = process.argv[2]
if (mode === 'proxy') runProxy()
else if (mode === 'render') await runRender()
else if (mode === 'health') runHealth()
else if (mode === 'launch-options') {
  process.stdout.write(`${JSON.stringify(chromiumLaunchOptions(readRenderConfig(process.env).proxyUrl))}\n`)
}
else {
  process.stderr.write('usage: neo-browser-service proxy | render | health | launch-options\n')
  process.exit(64)
}
