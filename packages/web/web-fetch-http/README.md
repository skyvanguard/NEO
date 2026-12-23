# @neo/web-fetch-http

English | [中文](README.zh.md)

An anonymous public HTTP(S) `WebFetchProvider` for the harness [web capability seam](../web/README.md) (`ctx.web`). It retrieves a concrete URL and returns a status code plus bounded decoded content.

This is an **implementation** package: it registers a provider into `ctx.web`, it does not own the key and it does not register a model-facing tool. It is a function/namespace plugin (`inject: ['web']`).

## Responsibility split

The provider owns **safe resource retrieval**: URL validation, HTTP transport, redirect policy, a resource-backstop timeout, abort propagation, byte caps, charset decoding, content-type classification, and binary rejection. `@neo/tool-web` owns **presentation** (HTML→markdown, truncation formatting). A non-2xx HTTP response is a *result* (status code + decoded body), not an error; `WebError` is reserved for failures to safely retrieve or represent the resource.

The provider's `timeoutMs` is a resource backstop for direct `ctx.web.fetch()` callers and misconfigured deployments, not the model-facing tool-call budget. [`dsh-tool-call-timeout-policy`](../../guard/timeout-policy/README.md) owns the `web_fetch` tool-call budget by arming `exec.signal`.

A shipping web-tool deployment sets the provider backstop above the tool budget, so model calls normally return `TOOL_TIMEOUT`. If the outer deadline reaches the provider first, the provider reports `WEB_ABORTED` and the outer policy replaces it with `TOOL_TIMEOUT`. `WEB_FETCH_TIMEOUT` therefore identifies a direct service caller whose provider budget elapsed.

## Transport hygiene

- Accepts only `http:` and `https:` URLs; rejects credentials in URLs (`WEB_BLOCKED_URL`) and over-long/malformed URLs (`WEB_INVALID_URL`).
- Enforces a max URL length, response byte cap (`WEB_FETCH_TOO_LARGE`), decoded body character cap, timeout (`WEB_FETCH_TIMEOUT`), and redirect hop cap.
- Refuses a private, loopback, link-local, multicast or reserved target (`WEB_BLOCKED_URL`) on every hop: a literal IP is classified directly, a host name is resolved and every answer classified, and a pinned dispatcher validates the address the socket connects to, which closes the DNS-rebinding window. `allowPrivateAddresses: true` opts out.
- Propagates the caller's abort signal (`WEB_ABORTED`) into the network request and the streaming read.
- Follows only redirects that **stay on the same host**: the same origin, an upgrade from `http` to `https` between the default ports, and a leading `www.` label added or removed (alone or with the upgrade). Each followed hop is validated as a request URL, passes the private-address checks, and counts against `maxRedirects`. A downgrade to `http`, any other host name (another subdomain included), and any other port change fail with `WEB_REDIRECT_BLOCKED` and the message `cross-origin redirect to <origin> is not followed automatically; retry against that URL directly`, so a new origin takes a new tool call ([decision](../../../.agents/notes/implemented/architecture/2026-12-23-web-fetch-follows-same-host-redirects.md)).
- Sends an explicit product `User-Agent`, never a browser disguise.
- Rejects unsupported (e.g. binary) content types with `WEB_UNSUPPORTED_CONTENT_TYPE`.

## Network failures

A request that produces no usable response fails with `WEB_PROVIDER_ERROR` and a message that names the cause: `web fetch failed: <reason> (<CODE>)`. Node's `fetch` reports every transport failure as `TypeError: fetch failed` and keeps the diagnosis on the `cause` chain; the provider takes the first error code on that chain (an `AggregateError` of per-address failures included) and writes the reason with the host and effective port of the hop that failed. The original rejection stays on the `WebError`'s `cause`.

| Code | Message after `web fetch failed: ` |
|---|---|
| `ENOTFOUND` | `could not resolve host "<host>" (ENOTFOUND)` |
| `EAI_AGAIN` | `the DNS lookup for "<host>" got no answer (EAI_AGAIN)` |
| `ECONNREFUSED` | `connection refused by <host>:<port> (ECONNREFUSED)` |
| `ECONNRESET` | `connection reset by <host>:<port> (ECONNRESET)` |
| `ETIMEDOUT` | `connection to <host>:<port> timed out (ETIMEDOUT)` |
| `EHOSTUNREACH` | `no route to <host>:<port> (EHOSTUNREACH)` |
| `ENETUNREACH` | `network unreachable on the way to <host>:<port> (ENETUNREACH)` |
| `UND_ERR_CONNECT_TIMEOUT` | `connect to <host>:<port> timed out after <N> s (UND_ERR_CONNECT_TIMEOUT)`; the duration is the HTTP client's connect timeout, read from its message |
| `UND_ERR_SOCKET` | `<host>:<port> closed the connection before the response was complete (UND_ERR_SOCKET)` |
| `UND_ERR_HEADERS_TIMEOUT` | `<host>:<port> accepted the connection and sent no response headers (UND_ERR_HEADERS_TIMEOUT)` |
| `UND_ERR_BODY_TIMEOUT` | `<host>:<port> stopped sending the response body (UND_ERR_BODY_TIMEOUT)` |
| an X.509 verification code (`CERT_HAS_EXPIRED`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `ERR_TLS_CERT_ALTNAME_INVALID`, …) | `TLS certificate problem: <the verifier's message> (<CODE>)`, for example `TLS certificate problem: certificate has expired (CERT_HAS_EXPIRED)` |
| `ERR_SSL_<REASON>` | `TLS handshake with <host>:<port> failed: <reason> (ERR_SSL_<REASON>)` |

Any other code is followed by the cause's own message. An error without a code is described by the innermost message of the chain, and `bad port` (the fetch standard's blocked-port list: 22, 25, 6000 and others are refused before any connection) is spelled out as such. Quoted text is one line of at most 300 characters. The message carries no stack and no source location: an OpenSSL error-queue entry is reduced to its reason field.

## Config

| Key | Default | Meaning |
|---|---|---|
| `maxUrlLength` | `2048` | Maximum accepted request URL length. |
| `maxResponseBytes` | `5_000_000` | Maximum response body size in bytes. A longer body is cut there and the result says `truncated`. This is the only size limit: the whole decoded text of what was downloaded is returned. |
| `timeoutMs` | `30_000` | Fetch timeout within Node's timer range — a resource backstop for direct `ctx.web.fetch()` callers, not the model-facing tool-call budget (that is `dsh-tool-call-timeout-policy`). |
| `maxRedirects` | `5` | Maximum same-host redirect hops (`0` follows none, the `http` to `https` upgrade included). |
| `userAgent` | `NEO/0.1` | `User-Agent` header. |
| `allowPrivateAddresses` | `false` | Skip the private-address guard, for a deployment authorized to target internal infrastructure or a loopback test server. |

The numeric limits are validated at plugin construction: every cap except `maxRedirects` must be a positive finite number, and `maxRedirects` must be a non-negative integer. An invalid value throws rather than silently constructing a provider with nonsensical limits.

`maxBodyChars` (default 100,000) no longer exists. It cut the decoded text before the consumer saw it, so a long article reached [`@neo/tool-web`](../tool-web/README.md) as its first 100,000 characters of HTML, most of them navigation, and the main content could not be extracted from what was left. The consumer now bounds what the model reads by returning the text in parts. A deployment that still sets the key loads as before and the value is ignored.

## Model Experience

Indirectly, through [`@neo/tool-web`](../tool-web/README.md), which turns this provider's decoded body into the text it returns in parts (an HTML page as the markdown of its main content) and retains provider failures, including the `web fetch failed: <reason> (<CODE>)` text of a network failure, while redirects, headers, and transport mechanics remain hidden.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **The private-address guard covers this provider only** — every hop is refused when its literal IP, or any address its host resolves to, is private, loopback, link-local, multicast or reserved, and a pinned dispatcher validates the address the socket connects to (`allowPrivateAddresses: true` turns both off). Other ways a session reaches the network (shell commands, a `run_code` program's own `fetch`) do not pass through it, so a host-level egress filter remains the last line of defense.
- **A tool-call policy sees only the requested URL** — a `tools/pre-execute` listener or hook that allows `web_fetch` per URL decides on the URL the model sent. The response may come from the same host over `https`, or with or without `www.`; a policy that must tell those apart sets `maxRedirects: 0`.
- **The blocked-port list of the fetch standard applies** — ports such as 22, 25 and 6000 are refused by the HTTP client before any connection, and the failure says so; reaching them needs another tool.
- **Only textual content decodes** — html/xhtml and `text/*`-plus-JSON/XML families; a missing `Content-Type` or any binary type throws `WEB_UNSUPPORTED_CONTENT_TYPE`, and text-extractable PDF decoding is named deferred work.
- **Charset comes only from the `Content-Type` header** (UTF-8 default) — an HTML `<meta charset>` declaration is ignored, and a declared-but-unrecognized charset label throws rather than falling back.
