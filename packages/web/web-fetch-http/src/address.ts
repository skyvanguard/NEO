/**
 * Classifies an IP literal as public or not: the deny-list of private, loopback, link-local,
 * shared (carrier-grade NAT), multicast and reserved ranges that nothing reaching the public web
 * may connect to. Pure functions with no import, so the egress proxy of
 * `@neo/web-fetch-browser`, which runs in its own container, applies the same list as this
 * provider instead of a copy of it.
 *
 * @module @neo/web-fetch-http/address
 */

/**
 * Parse a dotted-quad IPv4 string to its unsigned 32-bit value, or `undefined`
 * when it is not four decimal octets in range. Pure; no DNS.
 *
 * @param ip - a candidate dotted-quad string.
 * @returns the 32-bit value, or `undefined` when `ip` is not a valid IPv4.
 */
function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const octet = Number(part)
    if (octet > 255) return undefined
    value = value * 256 + octet
  }
  return value >>> 0
}

/** True when `value` (a 32-bit IPv4) falls in a private/loopback/reserved range. */
function isBlockedIpv4(value: number): boolean {
  const inRange = (base: number, bits: number): boolean => {
    const mask = (0xffffffff << (32 - bits)) >>> 0
    return (value & mask) === (base & mask)
  }
  return (
    inRange(0x00000000, 8) || // 0.0.0.0/8      "this host on this network"
    inRange(0x0a000000, 8) || // 10.0.0.0/8     private
    inRange(0x64400000, 10) || // 100.64.0.0/10  carrier-grade NAT (shared)
    inRange(0x7f000000, 8) || // 127.0.0.0/8    loopback
    inRange(0xa9fe0000, 16) || // 169.254.0.0/16 link-local (incl. cloud metadata)
    inRange(0xac100000, 12) || // 172.16.0.0/12  private
    inRange(0xc0000000, 24) || // 192.0.0.0/24   IETF protocol assignments
    inRange(0xc0a80000, 16) || // 192.168.0.0/16 private
    inRange(0xc6120000, 15) || // 198.18.0.0/15  benchmarking
    inRange(0xe0000000, 4) || // 224.0.0.0/4    multicast
    inRange(0xf0000000, 4) // 240.0.0.0/4    reserved / broadcast
  )
}

/**
 * Expand a (net.isIPv6-validated) IPv6 string to its 16 bytes, folding any
 * trailing dotted-quad and `::` compression. Returns `undefined` only on shapes
 * `net.isIPv6` would already reject (defensive). Pure; no DNS.
 */
function ipv6ToBytes(ip: string): number[] | undefined {
  const zone = ip.indexOf('%')
  let addr = zone === -1 ? ip : ip.slice(0, zone)
  const lastColon = addr.lastIndexOf(':')
  const tail = addr.slice(lastColon + 1)
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail)
    /* v8 ignore next -- net.isIPv6 already rejects a malformed embedded IPv4. */
    if (v4 === undefined) return undefined
    addr = `${addr.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`
  }
  const sides = addr.split('::')
  /* v8 ignore next -- more than one "::" is not a valid IPv6. */
  if (sides.length > 2) return undefined
  const toWords = (part: string): number[] => (part === '' ? [] : part.split(':').map(group => parseInt(group, 16)))
  /* v8 ignore next -- split always yields index 0; the ?? only guards the type. */
  const head = toWords(sides[0] ?? '')
  /* v8 ignore next -- index 1 exists whenever a "::" split the string; the ?? only guards the type. */
  const rear = sides.length === 2 ? toWords(sides[1] ?? '') : []
  const missing = sides.length === 2 ? 8 - head.length - rear.length : 0
  /* v8 ignore next -- a negative fill count is not a valid IPv6. */
  if (missing < 0) return undefined
  const words = [...head, ...Array<number>(missing).fill(0), ...rear]
  /* v8 ignore next -- a group count other than 8, or a non-hex word, is already rejected upstream. */
  if (words.length !== 8 || words.some(word => Number.isNaN(word) || word < 0 || word > 0xffff)) return undefined
  return words.flatMap(word => [(word >>> 8) & 0xff, word & 0xff])
}

/** Read four bytes of an expanded IPv6 at `offset` as an embedded IPv4 value. */
function embeddedIpv4(bytes: number[], offset: number): number {
  return bytes.slice(offset, offset + 4).reduce((acc, byte) => acc * 256 + byte, 0) >>> 0
}

/** True when the 16 IPv6 bytes fall in a loopback/ULA/link-local/embedded-private range. */
function isBlockedIpv6(bytes: number[]): boolean {
  /* v8 ignore next -- a validated IPv6 always has byte 0; the ?? only guards the type for the arithmetic below. */
  const byte0 = bytes.at(0) ?? 0
  /* v8 ignore next -- a validated IPv6 always has byte 1; the ?? only guards the type for the arithmetic below. */
  const byte1 = bytes.at(1) ?? 0
  if (bytes.every(byte => byte === 0)) return true // ::            unspecified
  if (bytes.slice(0, 15).every(byte => byte === 0) && bytes.at(15) === 1) return true // ::1 loopback
  if (bytes.slice(0, 10).every(byte => byte === 0) && bytes.at(10) === 0xff && bytes.at(11) === 0xff) {
    return isBlockedIpv4(embeddedIpv4(bytes, 12)) // ::ffff:0:0/96 IPv4-mapped
  }
  if (bytes.slice(0, 12).every(byte => byte === 0)) {
    return isBlockedIpv4(embeddedIpv4(bytes, 12)) // ::a.b.c.d deprecated IPv4-compatible (::/96)
  }
  if (byte0 === 0x00 && byte1 === 0x64 && bytes.at(2) === 0xff && bytes.at(3) === 0x9b && bytes.slice(4, 12).every(byte => byte === 0)) {
    return isBlockedIpv4(embeddedIpv4(bytes, 12)) // 64:ff9b::/96 NAT64
  }
  if (byte0 === 0x20 && byte1 === 0x02) return isBlockedIpv4(embeddedIpv4(bytes, 2)) // 2002::/16 6to4
  if ((byte0 & 0xfe) === 0xfc) return true // fc00::/7   unique local
  if (byte0 === 0xfe && (byte1 & 0xc0) === 0x80) return true // fe80::/10  link-local
  if (byte0 === 0xff) return true // ff00::/8   multicast
  return false
}

/**
 * Classify an IP literal as one that must never be reached through the public
 * fetch provider: any private, loopback, link-local (incl. cloud-metadata
 * 169.254.169.254), unique-local, multicast, or reserved range, across IPv4,
 * IPv6, and IPv4-mapped / NAT64 / 6to4 embeddings. A non-IP string returns
 * `false` — the caller resolves hostnames via DNS and classifies each result.
 * Pure and network-free.
 *
 * @param ip - an IP literal (no brackets), or a hostname (returns `false`).
 * @returns true when the literal is a blocked internal/reserved address.
 */
export function isBlockedAddress(ip: string): boolean {
  const v4 = ipv4ToInt(ip)
  if (v4 !== undefined) return isBlockedIpv4(v4)
  const bytes = ipv6ToBytes(ip)
  if (bytes !== undefined && bytes.length === 16) return isBlockedIpv6(bytes)
  return false
}
