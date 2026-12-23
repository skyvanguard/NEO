/**
 * Names what failed when a request produced no usable response. Node's `fetch` rejects every
 * transport failure as `TypeError: fetch failed`; the diagnosis (the error code, the certificate
 * problem, the connect timeout) is on the `cause` chain. The text is written for the model: a
 * short reason and the code that proves it, with no stack and no source location.
 * @module @neo/web-fetch-http/network-failure
 */

/** Upper bound on errors inspected in one chain (`cause` links plus `AggregateError` members). */
const MAX_INSPECTED_ERRORS = 16

/** Longest cause text quoted in a failure description. */
const MAX_DETAIL_CHARS = 300

/** The host a request was sent to, as the failure description names it. */
interface Peer {
  /** Host name or IP literal, as written in the URL. */
  readonly host: string
  /** Effective port: the URL's own, or the scheme default. */
  readonly port: string
  /** `host:port`. */
  readonly at: string
}

/** One error of a cause chain, reduced to what the description reads. */
interface InspectedError {
  /** The error's string `code`, when it carries one. */
  readonly code: string | undefined
  /** The error's own message. */
  readonly message: string
}

/**
 * X.509 verification failures, by the names Node gives them (`CERT_HAS_EXPIRED`,
 * `DEPTH_ZERO_SELF_SIGNED_CERT`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `ERR_TLS_CERT_ALTNAME_INVALID`, …).
 * Their messages already say which check failed, so the description quotes them.
 */
const CERTIFICATE_CODE = /CERT|ISSUER|SIGNATURE|CRL|INVALID_CA|PATH_LENGTH_EXCEEDED|INVALID_PURPOSE|HOSTNAME_MISMATCH/

/** OpenSSL protocol failures: the code's own tail names the reason (`ERR_SSL_WRONG_VERSION_NUMBER`). */
const SSL_CODE_PREFIX = 'ERR_SSL_'

/**
 * One entry of OpenSSL's error queue, `<id>:error:<number>:<library>:<function>:<reason>:<file>:<line>:`, as
 * `EPROTO` messages embed it. Only the reason is quoted: the rest names a source file of the Node build.
 */
const OPENSSL_QUEUE_ENTRY = /[0-9a-f]+:error:[0-9a-f]+:[^:]*:[^:]*:([^:]*):/i

/** Characters of a cause message that are read; a certificate's alternative names can run to kilobytes. */
const MAX_SCANNED_CHARS = 1000

/** Reasons for the codes a fetch of a public or scanned host commonly ends in. */
const REASONS: ReadonlyMap<string, (peer: Peer, message: string) => string> = new Map([
  ['ENOTFOUND', (peer: Peer) => `could not resolve host "${peer.host}"`],
  ['EAI_AGAIN', (peer: Peer) => `the DNS lookup for "${peer.host}" got no answer`],
  ['ECONNREFUSED', (peer: Peer) => `connection refused by ${peer.at}`],
  ['ECONNRESET', (peer: Peer) => `connection reset by ${peer.at}`],
  ['ETIMEDOUT', (peer: Peer) => `connection to ${peer.at} timed out`],
  ['EHOSTUNREACH', (peer: Peer) => `no route to ${peer.at}`],
  ['ENETUNREACH', (peer: Peer) => `network unreachable on the way to ${peer.at}`],
  ['UND_ERR_CONNECT_TIMEOUT', (peer: Peer, message: string) => `connect to ${peer.at} timed out${connectTimeoutSuffix(message)}`],
  ['UND_ERR_SOCKET', (peer: Peer) => `${peer.at} closed the connection before the response was complete`],
  ['UND_ERR_HEADERS_TIMEOUT', (peer: Peer) => `${peer.at} accepted the connection and sent no response headers`],
  ['UND_ERR_BODY_TIMEOUT', (peer: Peer) => `${peer.at} stopped sending the response body`],
])

/**
 * Describe a failed request: a short reason followed by the error code in parentheses, or the
 * innermost message when no error of the chain carries a code.
 *
 * @param error - the value `fetch` or the body reader rejected with.
 * @param target - the URL of the hop that failed; its host and port are named in the reason.
 * @returns one line such as `connection refused by example.com:8443 (ECONNREFUSED)`.
 */
export function describeNetworkFailure(error: unknown, target: URL): string {
  const port = target.port.length > 0 ? target.port : target.protocol === 'https:' ? '443' : '80'
  const peer: Peer = { host: target.hostname, port, at: `${target.hostname}:${port}` }
  const chain = inspectChain(error)
  const coded = chain.find(entry => entry.code !== undefined)
  if (coded?.code !== undefined) return `${codedReason(coded.code, coded.message, peer)} (${coded.code})`
  const innermost = chain.findLast(entry => entry.message.length > 0)
  if (innermost === undefined) return `the request to ${peer.at} failed and the HTTP client reported no cause`
  // The fetch standard refuses a list of ports (22, 25, 6000, …) before any connection is attempted.
  if (innermost.message === 'bad port') return `port ${peer.port} is on the HTTP client's blocked-port list, so no connection was attempted (bad port)`
  return quoteDetail(innermost.message)
}

/** Walk `cause` links and `AggregateError` members breadth-first, outermost error first. */
function inspectChain(error: unknown): InspectedError[] {
  const inspected: InspectedError[] = []
  const queue: unknown[] = [error]
  for (let index = 0; index < queue.length && index < MAX_INSPECTED_ERRORS; index++) {
    const current = queue[index]
    if (!(current instanceof Error)) {
      // A thrown non-Error at the root is the only description there is; a non-Error cause adds nothing.
      if (index === 0) inspected.push({ code: undefined, message: String(current) })
      continue
    }
    const code: unknown = (current as { code?: unknown }).code
    inspected.push({ code: typeof code === 'string' && code.length > 0 ? code : undefined, message: current.message })
    if (current.cause !== undefined) queue.push(current.cause)
    if (current instanceof AggregateError) queue.push(...current.errors as unknown[])
  }
  return inspected
}

/** The reason for one coded error: the table entry, a TLS class, or the error's own text. */
function codedReason(code: string, message: string, peer: Peer): string {
  const known = REASONS.get(code)
  if (known !== undefined) return known(peer, message)
  // Before the certificate test: a handshake alert can name a certificate (`ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED`
  // is the server asking for a client certificate), and it is the peer refusing, not this side's verification failing.
  if (code.startsWith(SSL_CODE_PREFIX)) {
    return `TLS handshake with ${peer.at} failed: ${code.slice(SSL_CODE_PREFIX.length).toLowerCase().replaceAll('_', ' ')}`
  }
  if (CERTIFICATE_CODE.test(code)) return `TLS certificate problem: ${quoteDetail(message)}`
  const detail = quoteDetail(message)
  return detail.length > 0 ? detail : `the request to ${peer.at} failed`
}

/** ` after N s`, read from undici's connect-timeout message; empty when the message names no timeout. */
function connectTimeoutSuffix(message: string): string {
  const milliseconds = /timeout: (\d+)ms/.exec(message)?.[1]
  return milliseconds === undefined ? '' : ` after ${Number(milliseconds) / 1000} s`
}

/** Quote an error message on one bounded line; an OpenSSL queue entry is reduced to its reason. */
function quoteDetail(message: string): string {
  const scanned = message.slice(0, MAX_SCANNED_CHARS)
  const line = (OPENSSL_QUEUE_ENTRY.exec(scanned)?.[1] ?? scanned).replace(/\s+/g, ' ').trim()
  // `toWellFormed`: the cut can fall between the two halves of a character outside the basic plane.
  return line.length > MAX_DETAIL_CHARS ? `${line.slice(0, MAX_DETAIL_CHARS).toWellFormed()}…` : line
}
