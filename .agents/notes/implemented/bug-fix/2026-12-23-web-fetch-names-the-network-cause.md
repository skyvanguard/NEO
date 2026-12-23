# Agent Note: A failed `web_fetch` names its network cause

Status: implemented

## Problem

`web_fetch` is used for reconnaissance as much as for reading, and there the way a request fails is the finding: a host that does not exist, a port that refuses, a port that drops the connection, and a certificate that is expired or issued for another name are four different facts about a target. The session logs of one deployment (105 logs, 2026-08-17 to 2026-12-22) hold 509 direct `web_fetch` calls, of which 98 failed, and 69 of those failures read `web fetch failed: TypeError: fetch failed` and nothing else. They were on 18 hosts; 26 were on hosts that do not resolve today and 43 on hosts that do, and the message was the same for both.

The cause was never missing, only dropped. Node's `fetch` rejects every transport failure with a bare `TypeError: fetch failed` and puts the diagnosis on `cause`: an error with a `code` (`ENOTFOUND`, `ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`, `CERT_HAS_EXPIRED`), or an `AggregateError` of one failure per address tried. `translateAbortOrNetwork` in `packages/web/web-fetch-http/src/provider.ts` rendered the rejection with `String(error)`, which prints the wrapper.

## Decision

A `WEB_PROVIDER_ERROR` for a request that got no usable response reads `web fetch failed: <reason> (<CODE>)`. `src/network-failure.ts` walks the rejection's `cause` links and `AggregateError` members breadth-first, at most 16 errors, takes the first one with a string `code`, and writes the reason from a table keyed by that code. The reason names the host and effective port of the hop that failed, taken from the URL the provider requested, so a failure after a followed redirect names the host it happened on.

- The table covers resolution (`ENOTFOUND`, `EAI_AGAIN`), connection (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`) and the HTTP client's own codes (`UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_SOCKET`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`). The connect timeout says how long it waited, read from undici's message (`timeout: 10000ms`), and omits the duration when the message has none.
- An X.509 verification code becomes `TLS certificate problem: <message>`. The verifier's message already says which check failed (`certificate has expired`, `self-signed certificate`, the alternative names the certificate does cover), so it is quoted. An `ERR_SSL_<REASON>` code becomes `TLS handshake with <host>:<port> failed: <reason>`, written from the code, because its message is an OpenSSL error-queue entry that ends in a source file and line of the Node build. The `ERR_SSL_` prefix is tested before the X.509 names: a handshake alert can name a certificate (`ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED` is a server asking for a client certificate), and reading it as a certificate that failed verification would report a finding the target does not have.
- Any other code is followed by its own message. A rejection with no code anywhere is described by the innermost message, and undici's `bad port` is spelled out: the fetch standard refuses a list of ports (22, 25, 6000 and others) before connecting, which a model probing a target would otherwise read as the target's answer.
- Quoted text is collapsed to one line and cut at 300 characters, never through the middle of a character, after reading at most 1,000: a certificate's alternative names are server-controlled and can run to kilobytes. An OpenSSL queue entry inside a quoted message is reduced to its reason field.
- The pre-flight DNS lookup of the private-address guard reports through the same function, so `could not resolve host "<host>"` now carries the resolver's code. The original rejection stays on the `WebError`'s `cause`, and the error code stays `WEB_PROVIDER_ERROR`.

The failure while reading a body (the server closes the connection after the headers) goes through the same translation and is now covered by a test against a real socket, which replaced a coverage exemption.

## Alternatives considered

- **`errorChain` from `@neo/llm`**, which renders a whole cause chain for diagnostics. It would have printed `fetch failed: connect ECONNREFUSED 203.0.113.9:443`: the wrapper first, no stable wording to act on, and for TLS protocol failures the OpenSSL source location. It is a renderer for logs and notices; this text is model-facing and needs the code set apart and the reason phrased the same way every time.
- **New `WebError` codes per cause** (`WEB_DNS`, `WEB_TLS`, …). The seam's note keeps one `WEB_PROVIDER_ERROR` for provider and network failure and asks for a descriptive message; no consumer routes on the difference, and the model reads the message.
- **Naming the resolved IP address** from the error's `address` field. It is present for some codes and absent for others, and an aggregate carries one per address tried. The URL's host and port are always known and are what the model asked for.
- **A fixed sentence for every X.509 code.** There are about thirty, and Node's own messages are already short and specific. Quoting them keeps the alternative names of a mismatched certificate, which a fixed sentence would drop.
- **Raising the connect timeout or making it a config key.** Not needed to report it, and no log shows the 10-second default being wrong.

## Consequences

- A network failure costs about 60 to 120 characters in a tool result at the tail of the conversation where it cost 41; no cached prefix changes.
- Text chosen by the remote server can appear in the message: the alternative names of a certificate, bounded to one line of 300 characters. It is the same class of untrusted text as a fetched page.
- The wording depends on undici's and Node's codes, which are stable, and in one place on undici's connect-timeout message. If that message changes, the duration disappears and the rest of the sentence stays.
- Search providers still report a transport failure as `<provider> search request failed: TypeError: fetch failed`. They talk to one configured endpoint, and no logged search failed that way.
