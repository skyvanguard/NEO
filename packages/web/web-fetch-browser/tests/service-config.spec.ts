import { describe, expect, it } from 'vitest'
import { chromiumLaunchOptions, readProxyConfig, readRenderConfig } from '../src/service-config.ts'
import type { Env } from '../src/service-config.ts'

const proxyEnv: Env = { NEO_BROWSER_PROXY_LISTEN: '172.30.251.2:3128', NEO_BROWSER_PROXY_CLIENTS: '172.30.251.3' }
const renderEnv: Env = { NEO_BROWSER_SOCKET: '/run/neo-browser/render.sock', NEO_BROWSER_PROXY_URL: 'http://172.30.251.2:3128' }

describe('the egress proxy\'s configuration', () => {
  it('needs only where to listen and whom to serve; ports 80 and 443 and every bound have a default', () => {
    const config = readProxyConfig(proxyEnv)

    expect(config.listen).toEqual({ host: '172.30.251.2', port: 3128 })
    expect([...config.allowedClients]).toEqual(['172.30.251.3'])
    expect([...config.policy.allowedPorts]).toEqual([80, 443])
    expect(config.policy.denied.rules).toEqual([])
    expect(config.limits).toEqual({
      maxConnections: 256,
      maxHeaderBytes: 16_384,
      headerTimeoutMs: 10_000,
      connectTimeoutMs: 10_000,
      idleTimeoutMs: 30_000,
      maxConnectionMs: 120_000,
      maxConnectionBytes: 67_108_864,
    })
    expect(config.dnsTimeoutMs).toBe(3_000)
  })

  it('takes every value from the environment, with lists separated by commas', () => {
    const config = readProxyConfig({
      NEO_BROWSER_PROXY_LISTEN: ' 10.9.8.2:8118 ',
      NEO_BROWSER_PROXY_CLIENTS: '10.9.8.3, 10.9.8.4,',
      NEO_BROWSER_PROXY_PORTS: '443, 8443',
      NEO_BROWSER_PROXY_DENY: '203.0.113.50, 198.51.100.0/24, 2001:db8::1, 2001:db8:1::/48',
      NEO_BROWSER_PROXY_MAX_CONNECTIONS: '64',
      NEO_BROWSER_PROXY_MAX_HEADER_BYTES: '8192',
      NEO_BROWSER_PROXY_HEADER_TIMEOUT_MS: '5000',
      NEO_BROWSER_PROXY_CONNECT_TIMEOUT_MS: '4000',
      NEO_BROWSER_PROXY_IDLE_TIMEOUT_MS: '15000',
      NEO_BROWSER_PROXY_MAX_CONNECTION_MS: '60000',
      NEO_BROWSER_PROXY_MAX_CONNECTION_BYTES: '1048576',
      NEO_BROWSER_PROXY_DNS_TIMEOUT_MS: '1500',
    })

    expect(config.listen).toEqual({ host: '10.9.8.2', port: 8118 })
    expect([...config.allowedClients]).toEqual(['10.9.8.3', '10.9.8.4'])
    expect([...config.policy.allowedPorts]).toEqual([443, 8443])
    expect(config.limits).toEqual({
      maxConnections: 64,
      maxHeaderBytes: 8_192,
      headerTimeoutMs: 5_000,
      connectTimeoutMs: 4_000,
      idleTimeoutMs: 15_000,
      maxConnectionMs: 60_000,
      maxConnectionBytes: 1_048_576,
    })
    expect(config.dnsTimeoutMs).toBe(1_500)
    const { denied } = config.policy
    expect(denied.check('203.0.113.50', 'ipv4')).toBe(true)
    expect(denied.check('203.0.113.51', 'ipv4')).toBe(false)
    expect(denied.check('198.51.100.200', 'ipv4')).toBe(true)
    expect(denied.check('2001:db8::1', 'ipv6')).toBe(true)
    expect(denied.check('2001:db8:1:ffff::9', 'ipv6')).toBe(true)
    expect(denied.check('2001:db8:2::9', 'ipv6')).toBe(false)
  })

  it('treats an empty variable as unset', () => {
    const config = readProxyConfig({ ...proxyEnv, NEO_BROWSER_PROXY_DENY: ' ', NEO_BROWSER_PROXY_PORTS: ' ', NEO_BROWSER_PROXY_MAX_CONNECTIONS: '', NEO_BROWSER_PROXY_IDLE_TIMEOUT_MS: '  ' })
    expect(config.policy.denied.rules).toEqual([])
    expect([...config.policy.allowedPorts]).toEqual([80, 443])
    expect(config.limits.maxConnections).toBe(256)
    expect(config.limits.idleTimeoutMs).toBe(30_000)
  })

  it.each([
    ['no listen address', { NEO_BROWSER_PROXY_LISTEN: undefined }, 'NEO_BROWSER_PROXY_LISTEN is required'],
    ['an empty listen address', { NEO_BROWSER_PROXY_LISTEN: '  ' }, 'NEO_BROWSER_PROXY_LISTEN is required'],
    ['a listen address without a port', { NEO_BROWSER_PROXY_LISTEN: '172.30.251.2' }, 'NEO_BROWSER_PROXY_LISTEN must be <IPv4 address>:<port>'],
    ['a listen address that is a name', { NEO_BROWSER_PROXY_LISTEN: 'proxy:3128' }, 'NEO_BROWSER_PROXY_LISTEN must be <IPv4 address>:<port>'],
    ['a listen address that is not an address', { NEO_BROWSER_PROXY_LISTEN: '999.1.1.1:3128' }, 'NEO_BROWSER_PROXY_LISTEN must be <IPv4 address>:<port>'],
    ['every IPv6 address as the listen address', { NEO_BROWSER_PROXY_LISTEN: '[::]:3128' }, 'NEO_BROWSER_PROXY_LISTEN must be <IPv4 address>:<port>'],
    ['every IPv4 address as the listen address', { NEO_BROWSER_PROXY_LISTEN: '0.0.0.0:3128' }, 'NEO_BROWSER_PROXY_LISTEN must name the proxy\'s address on the browser\'s network, not every address'],
    ['a time longer than a timer takes', { NEO_BROWSER_PROXY_IDLE_TIMEOUT_MS: '2147483648' }, 'NEO_BROWSER_PROXY_IDLE_TIMEOUT_MS must be at most 2147483647, the longest delay a timer takes'],
    ['a listen port out of range', { NEO_BROWSER_PROXY_LISTEN: '172.30.251.2:70000' }, 'NEO_BROWSER_PROXY_LISTEN names "70000", which is not a port'],
    ['a listen port of zero', { NEO_BROWSER_PROXY_LISTEN: '172.30.251.2:0' }, 'NEO_BROWSER_PROXY_LISTEN names "0", which is not a port'],
    ['no client', { NEO_BROWSER_PROXY_CLIENTS: undefined }, 'NEO_BROWSER_PROXY_CLIENTS is required'],
    ['a client that is a network', { NEO_BROWSER_PROXY_CLIENTS: '172.30.251.0/29' }, 'NEO_BROWSER_PROXY_CLIENTS names "172.30.251.0/29", which is not an IPv4 address'],
    ['a client that is a name', { NEO_BROWSER_PROXY_CLIENTS: '172.30.251.3,render' }, 'NEO_BROWSER_PROXY_CLIENTS names "render", which is not an IPv4 address'],
    ['a port that is not a number', { NEO_BROWSER_PROXY_PORTS: '80,https' }, 'NEO_BROWSER_PROXY_PORTS names "https", which is not a port'],
    ['no port at all', { NEO_BROWSER_PROXY_PORTS: ' , ' }, 'NEO_BROWSER_PROXY_PORTS must name at least one port'],
    ['a denied entry that is not an address', { NEO_BROWSER_PROXY_DENY: '203.0.113.50,example.com' }, 'NEO_BROWSER_PROXY_DENY names "example.com", which is not an address or a network'],
    ['a denied network with two prefixes', { NEO_BROWSER_PROXY_DENY: '203.0.113.0/24/8' }, 'NEO_BROWSER_PROXY_DENY names "203.0.113.0/24/8", which is not an address or a network'],
    ['a denied IPv4 network with a prefix past 32', { NEO_BROWSER_PROXY_DENY: '203.0.113.0/33' }, 'NEO_BROWSER_PROXY_DENY names "203.0.113.0/33", whose prefix length is not valid'],
    ['a denied IPv6 network with a prefix past 128', { NEO_BROWSER_PROXY_DENY: '2001:db8::/129' }, 'NEO_BROWSER_PROXY_DENY names "2001:db8::/129", whose prefix length is not valid'],
    ['a denied network with a prefix that is not a number', { NEO_BROWSER_PROXY_DENY: '203.0.113.0/x' }, 'NEO_BROWSER_PROXY_DENY names "203.0.113.0/x", whose prefix length is not valid'],
    ['a bound of zero', { NEO_BROWSER_PROXY_MAX_CONNECTIONS: '0' }, 'NEO_BROWSER_PROXY_MAX_CONNECTIONS must be a positive integer, got "0"'],
    ['a bound that is not a whole number', { NEO_BROWSER_PROXY_IDLE_TIMEOUT_MS: '1.5' }, 'NEO_BROWSER_PROXY_IDLE_TIMEOUT_MS must be a positive integer, got "1.5"'],
    ['a negative bound', { NEO_BROWSER_PROXY_CONNECT_TIMEOUT_MS: '-1' }, 'NEO_BROWSER_PROXY_CONNECT_TIMEOUT_MS must be a positive integer, got "-1"'],
    ['a bound too large to count', { NEO_BROWSER_PROXY_MAX_CONNECTION_BYTES: '99999999999999999999' }, 'NEO_BROWSER_PROXY_MAX_CONNECTION_BYTES must be a positive integer, got "99999999999999999999"'],
    ['a header time that is not below the connection\'s', { NEO_BROWSER_PROXY_HEADER_TIMEOUT_MS: '120000' }, 'NEO_BROWSER_PROXY_HEADER_TIMEOUT_MS must be less than NEO_BROWSER_PROXY_MAX_CONNECTION_MS'],
  ])('does not start with %s', (_label, change, message) => {
    expect(() => readProxyConfig({ ...proxyEnv, ...change })).toThrow(new Error(message))
  })
})

describe('the render service\'s configuration', () => {
  it('needs only its socket and its proxy; every bound has a default', () => {
    expect(readRenderConfig(renderEnv)).toEqual({
      socketPath: '/run/neo-browser/render.sock',
      proxyUrl: 'http://172.30.251.2:3128',
      limits: { maxConcurrent: 2, maxWaiting: 8, maxRenderMs: 60_000, maxHtmlBytes: 5_000_000 },
      settleMs: 3_000,
      closeGraceMs: 5_000,
    })
  })

  it('takes every bound from the environment', () => {
    expect(readRenderConfig({
      ...renderEnv,
      NEO_BROWSER_MAX_RENDERS: '4',
      NEO_BROWSER_MAX_WAITING: '16',
      NEO_BROWSER_MAX_RENDER_MS: '30000',
      NEO_BROWSER_MAX_HTML_BYTES: '1000000',
      NEO_BROWSER_SETTLE_MS: '1500',
      NEO_BROWSER_CLOSE_GRACE_MS: '2000',
    })).toMatchObject({
      limits: { maxConcurrent: 4, maxWaiting: 16, maxRenderMs: 30_000, maxHtmlBytes: 1_000_000 },
      settleMs: 1_500,
      closeGraceMs: 2_000,
    })
  })

  it.each([
    ['no socket', { NEO_BROWSER_SOCKET: undefined }, 'NEO_BROWSER_SOCKET is required'],
    ['a relative socket path', { NEO_BROWSER_SOCKET: 'run/render.sock' }, 'NEO_BROWSER_SOCKET must be an absolute path'],
    ['no proxy', { NEO_BROWSER_PROXY_URL: undefined }, 'NEO_BROWSER_PROXY_URL is required'],
    ['a proxy named by host name', { NEO_BROWSER_PROXY_URL: 'http://neo-browser-proxy:3128' }, 'NEO_BROWSER_PROXY_URL must be http://<IPv4 address>:<port>'],
    ['a proxy without a port', { NEO_BROWSER_PROXY_URL: 'http://172.30.251.2' }, 'NEO_BROWSER_PROXY_URL must be http://<IPv4 address>:<port>'],
    ['a proxy of another scheme', { NEO_BROWSER_PROXY_URL: 'socks5://172.30.251.2:1080' }, 'NEO_BROWSER_PROXY_URL must be http://<IPv4 address>:<port>'],
    ['a proxy with a path', { NEO_BROWSER_PROXY_URL: 'http://172.30.251.2:3128/' }, 'NEO_BROWSER_PROXY_URL must be http://<IPv4 address>:<port>'],
    ['a proxy with credentials', { NEO_BROWSER_PROXY_URL: 'http://user:pass@172.30.251.2:3128' }, 'NEO_BROWSER_PROXY_URL must be http://<IPv4 address>:<port>'],
    ['a proxy address that is not one', { NEO_BROWSER_PROXY_URL: 'http://300.1.1.1:3128' }, 'NEO_BROWSER_PROXY_URL must be http://<IPv4 address>:<port>'],
    ['a proxy port out of range', { NEO_BROWSER_PROXY_URL: 'http://172.30.251.2:99999' }, 'NEO_BROWSER_PROXY_URL names "99999", which is not a port'],
    ['no render slot', { NEO_BROWSER_MAX_RENDERS: '0' }, 'NEO_BROWSER_MAX_RENDERS must be a positive integer, got "0"'],
    ['a render time longer than a timer takes', { NEO_BROWSER_MAX_RENDER_MS: '9999999999' }, 'NEO_BROWSER_MAX_RENDER_MS must be at most 2147483647, the longest delay a timer takes'],
    ['a byte cap that is not a number', { NEO_BROWSER_MAX_HTML_BYTES: '5MB' }, 'NEO_BROWSER_MAX_HTML_BYTES must be a positive integer, got "5MB"'],
  ])('does not start with %s', (_label, change, message) => {
    expect(() => readRenderConfig({ ...renderEnv, ...change })).toThrow(new Error(message))
  })
})

describe('the options the browser starts with', () => {
  it('keep the sandbox on and send every request, loopback included, to the proxy', () => {
    const options = chromiumLaunchOptions('http://172.30.251.2:3128')

    expect(options.headless).toBe(true)
    expect(options.chromiumSandbox).toBe(true)
    expect(options.proxy).toEqual({ server: 'http://172.30.251.2:3128', bypass: '<-loopback>' })
    expect(options.args).not.toContain('--no-sandbox')
  })

  it('turn off the ways around an HTTP proxy: QUIC, WebRTC over UDP, and the browser\'s own name resolution', () => {
    expect(chromiumLaunchOptions('http://172.30.251.2:3128').args).toEqual([
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 172.30.251.2',
    ])
  })

  it('leave signals to the service', () => {
    expect(chromiumLaunchOptions('http://172.30.251.2:3128')).toMatchObject({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  })
})
