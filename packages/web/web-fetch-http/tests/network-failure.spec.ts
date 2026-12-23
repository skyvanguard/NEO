import { describe, expect, it } from 'vitest'
import { describeNetworkFailure } from '../src/network-failure.ts'

/** An error carrying a `code`, as Node and undici raise them. */
function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** undici's wrapper: every transport failure is `TypeError: fetch failed` with the diagnosis on `cause`. */
function fetchFailed(cause: unknown): TypeError {
  return new TypeError('fetch failed', { cause })
}

const https = new URL('https://scan.example/path')
const http = new URL('http://scan.example/path')
const custom = new URL('https://scan.example:8443/path')

describe('describeNetworkFailure', () => {
  it('names the host that did not resolve', () => {
    expect(describeNetworkFailure(fetchFailed(coded('ENOTFOUND', 'getaddrinfo ENOTFOUND scan.example')), https))
      .toBe('could not resolve host "scan.example" (ENOTFOUND)')
    expect(describeNetworkFailure(coded('EAI_AGAIN', 'getaddrinfo EAI_AGAIN scan.example'), https))
      .toBe('the DNS lookup for "scan.example" got no answer (EAI_AGAIN)')
  })

  it('names the host and effective port for each connection failure', () => {
    expect(describeNetworkFailure(fetchFailed(coded('ECONNREFUSED', 'connect ECONNREFUSED 203.0.113.9:443')), https))
      .toBe('connection refused by scan.example:443 (ECONNREFUSED)')
    expect(describeNetworkFailure(fetchFailed(coded('ECONNRESET', 'read ECONNRESET')), http))
      .toBe('connection reset by scan.example:80 (ECONNRESET)')
    expect(describeNetworkFailure(fetchFailed(coded('ETIMEDOUT', 'connect ETIMEDOUT 203.0.113.9:8443')), custom))
      .toBe('connection to scan.example:8443 timed out (ETIMEDOUT)')
    expect(describeNetworkFailure(fetchFailed(coded('EHOSTUNREACH', 'connect EHOSTUNREACH')), https))
      .toBe('no route to scan.example:443 (EHOSTUNREACH)')
    expect(describeNetworkFailure(fetchFailed(coded('ENETUNREACH', 'connect ENETUNREACH')), https))
      .toBe('network unreachable on the way to scan.example:443 (ENETUNREACH)')
  })

  it('says how long the connect waited when undici reports it', () => {
    const timedOut = coded('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error (attempted address: scan.example:443, timeout: 10000ms)')
    expect(describeNetworkFailure(fetchFailed(timedOut), https))
      .toBe('connect to scan.example:443 timed out after 10 s (UND_ERR_CONNECT_TIMEOUT)')
    expect(describeNetworkFailure(fetchFailed(coded('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error')), https))
      .toBe('connect to scan.example:443 timed out (UND_ERR_CONNECT_TIMEOUT)')
  })

  it('distinguishes a closed connection, missing headers and a stalled body', () => {
    expect(describeNetworkFailure(new TypeError('terminated', { cause: coded('UND_ERR_SOCKET', 'other side closed') }), https))
      .toBe('scan.example:443 closed the connection before the response was complete (UND_ERR_SOCKET)')
    expect(describeNetworkFailure(fetchFailed(coded('UND_ERR_HEADERS_TIMEOUT', 'Headers Timeout Error')), https))
      .toBe('scan.example:443 accepted the connection and sent no response headers (UND_ERR_HEADERS_TIMEOUT)')
    expect(describeNetworkFailure(fetchFailed(coded('UND_ERR_BODY_TIMEOUT', 'Body Timeout Error')), https))
      .toBe('scan.example:443 stopped sending the response body (UND_ERR_BODY_TIMEOUT)')
  })

  it('says which certificate check failed', () => {
    expect(describeNetworkFailure(fetchFailed(coded('CERT_HAS_EXPIRED', 'certificate has expired')), https))
      .toBe('TLS certificate problem: certificate has expired (CERT_HAS_EXPIRED)')
    expect(describeNetworkFailure(fetchFailed(coded('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate')), https))
      .toBe('TLS certificate problem: self-signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)')
    expect(describeNetworkFailure(fetchFailed(coded('UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'unable to get local issuer certificate')), https))
      .toBe('TLS certificate problem: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)')
    const altnames = 'Hostname/IP does not match certificate\'s altnames: Host: scan.example. is not in the cert\'s altnames: DNS:*.other.example'
    expect(describeNetworkFailure(fetchFailed(coded('ERR_TLS_CERT_ALTNAME_INVALID', altnames)), https))
      .toBe(`TLS certificate problem: ${altnames} (ERR_TLS_CERT_ALTNAME_INVALID)`)
  })

  it('reads a TLS protocol failure from its code and never quotes the OpenSSL source location', () => {
    const openssl = 'C0BCF002367D0000:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number:'
      + '../deps/openssl/openssl/ssl/record/methods/tlsany_meth.c:77:\n'
    expect(describeNetworkFailure(fetchFailed(coded('ERR_SSL_WRONG_VERSION_NUMBER', openssl)), custom))
      .toBe('TLS handshake with scan.example:8443 failed: wrong version number (ERR_SSL_WRONG_VERSION_NUMBER)')
    expect(describeNetworkFailure(fetchFailed(coded('EPROTO', `write EPROTO ${openssl}`)), https))
      .toBe('wrong version number (EPROTO)')
  })

  it('reads a handshake alert that names a certificate as the peer refusing, not as a certificate that failed verification', () => {
    // A server that requires a client certificate: nothing is wrong with the certificate it presented.
    expect(describeNetworkFailure(fetchFailed(coded('ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED', 'tlsv13 alert certificate required')), https))
      .toBe('TLS handshake with scan.example:443 failed: tlsv13 alert certificate required (ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED)')
    expect(describeNetworkFailure(fetchFailed(coded('ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE', 'sslv3 alert bad certificate')), https))
      .toBe('TLS handshake with scan.example:443 failed: sslv3 alert bad certificate (ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE)')
    expect(describeNetworkFailure(fetchFailed(coded('ERR_SSL_WRONG_SIGNATURE_TYPE', 'wrong signature type')), https))
      .toBe('TLS handshake with scan.example:443 failed: wrong signature type (ERR_SSL_WRONG_SIGNATURE_TYPE)')
  })

  it('quotes the message of a code it has no reason for, on one bounded line', () => {
    expect(describeNetworkFailure(fetchFailed(coded('UND_ERR_INVALID_ARG', 'invalid\n  content-length   header')), https))
      .toBe('invalid content-length header (UND_ERR_INVALID_ARG)')
    expect(describeNetworkFailure(fetchFailed(coded('EADDRNOTAVAIL', '')), https))
      .toBe('the request to scan.example:443 failed (EADDRNOTAVAIL)')
    const long = describeNetworkFailure(fetchFailed(coded('CERT_UNTRUSTED', `DNS:${'a'.repeat(5000)}`)), https)
    expect(long).toBe(`TLS certificate problem: DNS:${'a'.repeat(296)}… (CERT_UNTRUSTED)`)
    // The cut falls inside a character that takes two code units: no half of it is quoted.
    const astral = describeNetworkFailure(fetchFailed(coded('CERT_UNTRUSTED', `${'a'.repeat(299)}\u{1F600}tail`)), https)
    expect(astral.isWellFormed()).toBe(true)
    expect(astral).toBe(`TLS certificate problem: ${'a'.repeat(299)}\uFFFD… (CERT_UNTRUSTED)`)
  })

  it('takes the code of an aggregate of per-address failures, or of its first coded member', () => {
    const members = [coded('ECONNREFUSED', 'connect ECONNREFUSED ::1:9'), coded('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:9')]
    const aggregate = Object.assign(new AggregateError(members, ''), { code: 'ECONNREFUSED' })
    expect(describeNetworkFailure(fetchFailed(aggregate), new URL('http://localhost:9/')))
      .toBe('connection refused by localhost:9 (ECONNREFUSED)')
    expect(describeNetworkFailure(fetchFailed(new AggregateError(members, '')), new URL('http://[::1]:9/')))
      .toBe('connection refused by [::1]:9 (ECONNREFUSED)')
  })

  it('explains a port the HTTP client refuses to connect to', () => {
    expect(describeNetworkFailure(fetchFailed(new Error('bad port')), new URL('http://scan.example:22/')))
      .toBe('port 22 is on the HTTP client\'s blocked-port list, so no connection was attempted (bad port)')
  })

  it('falls back to the innermost message when no error carries a code', () => {
    const parser = new Error('Response does not match the HTTP/1.1 protocol (Expected HTTP/, RTSP/ or ICE/)')
    expect(describeNetworkFailure(fetchFailed(parser), https))
      .toBe('Response does not match the HTTP/1.1 protocol (Expected HTTP/, RTSP/ or ICE/)')
    expect(describeNetworkFailure(new TypeError('fetch failed'), https)).toBe('fetch failed')
    expect(describeNetworkFailure(fetchFailed('a string cause'), https)).toBe('fetch failed')
  })

  it('describes a thrown non-Error and an error that says nothing', () => {
    expect(describeNetworkFailure('socket hang up', https)).toBe('socket hang up')
    expect(describeNetworkFailure(new Error(''), https)).toBe('the request to scan.example:443 failed and the HTTP client reported no cause')
  })

  it('stops inspecting a chain that never ends', () => {
    const loop = new Error('first')
    loop.cause = new Error('second', { cause: loop })
    expect(describeNetworkFailure(loop, https)).toBe('second')
  })
})
