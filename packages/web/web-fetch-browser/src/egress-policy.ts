/**
 * The egress policy of the browser's proxy: which destination a proxied request may reach. A
 * destination is a host and a port; the proxy resolves the host itself, refuses the request when
 * any address it resolves to is not a public one, and connects to the address it checked. The
 * list of non-public ranges is the one `@neo/web-fetch-http` applies to its own requests.
 * Pure apart from the resolver it is handed; no socket is opened here.
 *
 * @module @neo/web-fetch-browser/egress-policy
 */

import { isIP } from 'node:net'
import type { BlockList } from 'node:net'
import { isBlockedAddress } from '@neo/web-fetch-http/address'

/**
 * Why the proxy refused a destination, named after the error types of RFC 9209 (`Proxy-Status`):
 * `http_request_error` for a destination that is not written as a host and a port,
 * `http_request_denied` for a port outside the allowed ones, `destination_ip_prohibited` for an
 * address that is private, reserved or listed as denied, `destination_ip_unroutable` for a public
 * IPv6 address (the proxy has no IPv6 route), and `dns_error` for a name that does not resolve.
 */
export type EgressRefusal =
  | 'http_request_error'
  | 'http_request_denied'
  | 'destination_ip_prohibited'
  | 'destination_ip_unroutable'
  | 'dns_error'

/** What the proxy allows besides the built-in refusal of every non-public range. */
export interface EgressPolicy {
  /** The destination ports served. */
  readonly allowedPorts: ReadonlySet<number>
  /**
   * Addresses refused although they are public ones: the public addresses of the machine the
   * proxy runs on, whose services would otherwise be one hop away.
   */
  readonly denied: BlockList
}

/**
 * Resolve a host name to its IPv4 addresses. Rejects when the name does not resolve.
 *
 * @param host - a syntactically valid host name, lower case.
 * @returns the addresses, in the resolver's order.
 */
export type ResolveHost = (host: string) => Promise<readonly string[]>

/** The outcome of checking one destination: the address to connect to, or why not. */
export type EgressDecision =
  | { readonly allowed: true; readonly address: string; readonly port: number }
  | { readonly allowed: false; readonly reason: EgressRefusal }

/** A destination as a proxy request names it. */
export interface Authority {
  /** A host name or an IP literal, without brackets. */
  readonly host: string
  /** The destination port. */
  readonly port: number
}

const MAX_PORT = 65_535

/** `host:port` with a bracketed IPv6 literal or a name or IPv4 literal; the port is required. */
const AUTHORITY = /^(?:\[([0-9A-Fa-f:.]{2,45})\]|([A-Za-z0-9._-]{1,253})):([0-9]{1,5})$/

/** A DNS name: labels of letters, digits, hyphens and underscores, at most 63 characters each. */
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*\.?$/

/**
 * Parse the authority-form target of a `CONNECT` request.
 *
 * @param authority - the request target, `host:port`.
 * @returns the host and port, or `undefined` when the target is not exactly that.
 */
export function parseAuthority(authority: string): Authority | undefined {
  const match = AUTHORITY.exec(authority)
  if (match === null) return undefined
  const port = Number(match[3])
  if (port < 1 || port > MAX_PORT) return undefined
  return { host: (match[1] ?? match[2]) as string, port }
}

function refuse(reason: EgressRefusal): EgressDecision {
  return { allowed: false, reason }
}

/**
 * Decide whether the proxy may connect to a destination, and to which address. The port is
 * checked first. An IPv4 literal is classified as it stands; an IPv6 literal is always refused;
 * a host name must be a DNS name, is resolved once, and is refused when any of its addresses is
 * not a public IPv4 address or is on the deny-list. The caller connects to the returned address,
 * never to the name, so a second answer from DNS cannot change the destination after the check.
 *
 * @param destination - the host and port a proxy request named.
 * @param policy - the allowed ports and the extra denied addresses.
 * @param resolve - the resolver for host names.
 * @returns the address to connect to, or the reason for refusing.
 */
export async function decideEgress(destination: Authority, policy: EgressPolicy, resolve: ResolveHost): Promise<EgressDecision> {
  if (!policy.allowedPorts.has(destination.port)) return refuse('http_request_denied')
  const host = destination.host.toLowerCase()
  const family = isIP(host)
  if (family === 6) return refuse(isBlockedAddress(host) ? 'destination_ip_prohibited' : 'destination_ip_unroutable')
  let addresses: readonly string[]
  if (family === 4) {
    addresses = [host]
  } else {
    if (!HOST_NAME.test(host)) return refuse('http_request_error')
    try {
      addresses = await resolve(host)
    } catch {
      // Whatever the resolver failed with (no such name, no answer, a timeout), the name gave no address.
      return refuse('dns_error')
    }
  }
  const [first] = addresses
  if (first === undefined) return refuse('dns_error')
  for (const address of addresses) {
    // A resolver answer is outside data: anything that is not a public IPv4 address refuses the whole name.
    if (isIP(address) !== 4 || isBlockedAddress(address) || policy.denied.check(address, 'ipv4')) return refuse('destination_ip_prohibited')
  }
  return { allowed: true, address: first, port: destination.port }
}
