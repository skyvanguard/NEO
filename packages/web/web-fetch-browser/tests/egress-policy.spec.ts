import { BlockList } from 'node:net'
import { describe, expect, it } from 'vitest'
import { decideEgress, parseAuthority } from '../src/egress-policy.ts'
import type { EgressPolicy, ResolveHost } from '../src/egress-policy.ts'

const policy = (denied: (list: BlockList) => void = () => {}): EgressPolicy => {
  const list = new BlockList()
  denied(list)
  return { allowedPorts: new Set([80, 443]), denied: list }
}

/** A resolver over a fixed table that records what it was asked. */
function resolver(table: Record<string, readonly string[]>): { resolve: ResolveHost; asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    resolve: (host) => {
      asked.push(host)
      const answer = table[host]
      return answer === undefined ? Promise.reject(new Error('ENOTFOUND')) : Promise.resolve(answer)
    },
  }
}

const never: ResolveHost = () => Promise.reject(new Error('the resolver must not be asked'))

describe('the target of a CONNECT', () => {
  it('is a host name or an IPv4 literal with a port', () => {
    expect(parseAuthority('example.com:443')).toEqual({ host: 'example.com', port: 443 })
    expect(parseAuthority('203.0.113.7:80')).toEqual({ host: '203.0.113.7', port: 80 })
    expect(parseAuthority('EXAMPLE.com:65535')).toEqual({ host: 'EXAMPLE.com', port: 65_535 })
  })

  it('is an IPv6 literal in brackets with a port', () => {
    expect(parseAuthority('[::1]:443')).toEqual({ host: '::1', port: 443 })
    expect(parseAuthority('[2001:db8::1]:80')).toEqual({ host: '2001:db8::1', port: 80 })
  })

  it('is nothing else', () => {
    for (const target of [
      '', 'example.com', 'example.com:', ':443', 'example.com:0', 'example.com:65536', 'example.com:443:80', 'example.com:44a',
      'http://example.com:443', 'example.com:443/path', 'user@example.com:443', 'exa mple.com:443', '::1:443', '[::1]', '[::1]443',
      '[example.com]:443', 'example.com:443\r\nHost: other', 'fe80::1%eth0:443', '[fe80::1%eth0]:443',
    ]) {
      expect(parseAuthority(target), JSON.stringify(target)).toBeUndefined()
    }
  })
})

describe('the egress decision', () => {
  it('allows a public IPv4 literal on an allowed port without asking the resolver', async () => {
    expect(await decideEgress({ host: '203.0.113.7', port: 443 }, policy(), never)).toEqual({ allowed: true, address: '203.0.113.7', port: 443 })
  })

  it('refuses every port outside the allowed ones before anything else', async () => {
    for (const port of [22, 25, 53, 3128, 5432, 8080, 8443]) {
      expect(await decideEgress({ host: '203.0.113.7', port }, policy(), never), String(port)).toEqual({ allowed: false, reason: 'http_request_denied' })
      expect(await decideEgress({ host: 'example.com', port }, policy(), never), String(port)).toEqual({ allowed: false, reason: 'http_request_denied' })
    }
  })

  it('refuses loopback, private, link-local, shared, metadata, multicast and reserved IPv4 literals', async () => {
    for (const host of [
      '127.0.0.1', '127.8.9.10', '0.0.0.0', '10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.10', '169.254.169.254',
      '100.64.0.1', '100.100.100.100', '100.127.255.255', '198.18.0.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    ]) {
      expect(await decideEgress({ host, port: 80 }, policy(), never), host).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    }
  })

  it('refuses every IPv6 literal: the non-public ones as prohibited, the public ones as unroutable', async () => {
    for (const host of ['::1', '::', 'fc00::1', 'fd7a:115c:a1e0::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1']) {
      expect(await decideEgress({ host, port: 443 }, policy(), never), host).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    }
    for (const host of ['2606:4700:4700::1111', '2001:4860:4860::8888']) {
      expect(await decideEgress({ host, port: 443 }, policy(), never), host).toEqual({ allowed: false, reason: 'destination_ip_unroutable' })
    }
  })

  it('resolves a name once, lower-cased, and returns the first address it checked', async () => {
    const dns = resolver({ 'example.com': ['203.0.113.7', '203.0.113.8'] })
    expect(await decideEgress({ host: 'Example.COM', port: 443 }, policy(), dns.resolve)).toEqual({ allowed: true, address: '203.0.113.7', port: 443 })
    expect(dns.asked).toEqual(['example.com'])
  })

  it('refuses a name when any of its addresses is not public, wherever it stands in the answer', async () => {
    const dns = resolver({
      'loopback.example': ['127.0.0.1'],
      'lan.example': ['192.168.1.10'],
      'metadata.example': ['169.254.169.254'],
      'mixed.example': ['203.0.113.7', '10.0.0.1'],
      'mixed-first.example': ['10.0.0.1', '203.0.113.7'],
    })
    for (const host of ['loopback.example', 'lan.example', 'metadata.example', 'mixed.example', 'mixed-first.example']) {
      expect(await decideEgress({ host, port: 443 }, policy(), dns.resolve), host).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    }
  })

  it('refuses a name whose answer is not IPv4 addresses', async () => {
    const dns = resolver({ 'six.example': ['2606:4700:4700::1111'], 'odd.example': ['not-an-address'], 'second.example': ['203.0.113.7', '::1'] })
    for (const host of ['six.example', 'odd.example', 'second.example']) {
      expect(await decideEgress({ host, port: 443 }, policy(), dns.resolve), host).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    }
  })

  it('refuses a name that does not resolve or resolves to nothing', async () => {
    const dns = resolver({ 'empty.example': [] })
    expect(await decideEgress({ host: 'missing.example', port: 443 }, policy(), dns.resolve)).toEqual({ allowed: false, reason: 'dns_error' })
    expect(await decideEgress({ host: 'empty.example', port: 443 }, policy(), dns.resolve)).toEqual({ allowed: false, reason: 'dns_error' })
  })

  it('resolves single-label and odd-looking names like any other, and judges them by their addresses', async () => {
    const dns = resolver({ 'localhost': ['127.0.0.1'], 'neo-browser-render': ['172.30.251.3'], '0x7f.1': ['127.0.0.1'], '2130706433': ['127.0.0.1'], 'a_b.example.': ['203.0.113.9'] })
    for (const host of ['localhost', 'neo-browser-render', '0x7f.1', '2130706433']) {
      expect(await decideEgress({ host, port: 80 }, policy(), dns.resolve), host).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    }
    expect(await decideEgress({ host: 'a_b.example.', port: 80 }, policy(), dns.resolve)).toEqual({ allowed: true, address: '203.0.113.9', port: 80 })
  })

  it('refuses a host that is not a DNS name without asking the resolver', async () => {
    for (const host of ['', '.', 'a..b', '-a.example', 'a-.example', 'exa mple.com', 'a/b', 'a%25b', `${'a'.repeat(64)}.example`, `${'a.'.repeat(127)}a`, 'ex\u00E4mple.com', '127.0.0.1:80']) {
      expect(await decideEgress({ host, port: 80 }, policy(), never), JSON.stringify(host)).toEqual({ allowed: false, reason: 'http_request_error' })
    }
  })

  it('refuses an IPv6 address that names an interface as the link-local address it is', async () => {
    expect(await decideEgress({ host: 'fe80::1%eth0', port: 80 }, policy(), never)).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
  })

  it('refuses an address on the deny-list although it is public, as a literal and as an answer', async () => {
    const denying = policy((list) => {
      list.addAddress('203.0.113.50', 'ipv4')
      list.addSubnet('198.51.100.0', 24, 'ipv4')
    })
    const dns = resolver({ 'self.example': ['203.0.113.50'], 'net.example': ['203.0.113.7', '198.51.100.20'], 'other.example': ['203.0.113.51'] })
    expect(await decideEgress({ host: '203.0.113.50', port: 80 }, denying, never)).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    expect(await decideEgress({ host: '198.51.100.1', port: 80 }, denying, never)).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    expect(await decideEgress({ host: 'self.example', port: 80 }, denying, dns.resolve)).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    expect(await decideEgress({ host: 'net.example', port: 80 }, denying, dns.resolve)).toEqual({ allowed: false, reason: 'destination_ip_prohibited' })
    expect(await decideEgress({ host: 'other.example', port: 80 }, denying, dns.resolve)).toEqual({ allowed: true, address: '203.0.113.51', port: 80 })
  })
})
