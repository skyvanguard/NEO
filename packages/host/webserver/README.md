# @neo/host-webserver

English | [中文](README.zh.md)

Web HTTP and upgrade-route registration plugin (default-exported `WebServer`, config `{host, port, compression}`): a `node:http` server that listens on activation and provides `ctx.webServer`. `register(route)` adds a named `exact`/`prefix` HTTP route; `registerUpgrade(route)` adds an upgrade route for an exact pathname. A duplicate path within either table throws because route patterns are a composition-level contract and a collision is a misconfiguration; both methods return a disposer that removes the registration. `registerFallback(handler)` registers the one handler for requests that match no named route. A second registration throws; the SPA dist server [`@neo/host-frontend-static`](../frontend-static/README.md) is the shipped owner, and the server returns 404 while none is registered. `tapIndex(transform)` adds an index.html transform, and `applyIndexTaps(html)` runs a body through the registered transforms in order; the fallback handler calls it on every index response. `port` reads the listening port (the OS-assigned value when `port` is 0), and `host` reads the configured bind host (composition-time facts other plugins adapt to, e.g. the directory-picker chooser). HTTP match order is fixed: exact over the whole table, then longest prefix, then the fallback handler. Upgrades match exactly and unmatched connections are closed; registration order carries no request-facing semantics.

`send(req, res, status, headers, body)` is the carriage for an owner that holds a complete body: it writes and ends the response, and gzip-codes the body when the request's Accept-Encoding admits gzip, the media type is one of the text formats this server carries (`text/*` other than event streams, JSON, JavaScript, the web manifest, SVG), and the body is at least 1 KiB. A compressible body always answers `Vary: Accept-Encoding`, coded or not, and the coded length replaces any length the owner declared. A body the owner already coded (`content-encoding` set) is left alone, and a HEAD describes the uncoded representation rather than code a body to discard it. An owner that passes an `etag` makes a 200 to a GET or HEAD conditional: a request whose `If-None-Match` names that validator — weakly compared, so the coded and uncoded copies of one body match — is answered 304 with the headers alone. Owners of a stream — the event streams, a download — write to `res` themselves and are never coded. `compression: false` turns the coding off for a deployment that sits behind a proxy which already compresses, or whose readers are all on the same machine.

The package knows no harness concepts and serves no files: the `/api` HTTP bridge and downlink WebSockets are routes owned by the connection plugin, plugin bundles and the HMR event stream are routes owned by the modules/hmr plugins, and dist serving belongs to the fallback owner. The upgrade handler owns the protocol handshake and connection contents; the webserver only delivers the raw socket and request. `host` accepts only `127.0.0.1` (default posture) and `0.0.0.0` (deliberate network exposure). This server serves browsers only; Electron loads dist over `file://` and carries fetch over an IPC bridge. This package never prints; the URL line belongs to the shell.

A listen failure (EADDRINUSE…) throws out of activation and rejects Loader composition with the bind diagnostic; the failed candidate fiber is disposed. An HTTP request whose handling throws (a fallback owner's `decodeURIComponent` on a malformed %-escape, a client dropping mid-body) is answered 400 — or the socket destroyed when headers are already out — and logged as a warning; it never exits the process. An upgrade-handler exception or upgraded-socket transport error is logged as a warning and destroys its socket. Disposal starts `close()` and `closeAllConnections()`, destroys every tracked upgraded socket, and returns only after the HTTP server and those sockets have closed.

## Model Experience

None, as the package is a Web carrier between the browser and the HTTP/upgrade routes other plugins register; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **No TLS, auth, or origin policy** — binding a non-loopback address exposes the server to that network; deployment hardening (or fronting it with a real reverse proxy) is deliberately out of scope for the dev-facing v1.
- **gzip only, coded on every response** — no Brotli and no cache of coded bodies. The level is zlib's fastest because the bodies coded most often are API documents, coded anew on every call; the hashed assets and plugin bundles, which a better ratio would suit, reach a browser once per build.
- **Nothing bounds concurrent codings** — a client that can reach the port can request a large text file in a loop and keep the thread pool busy; binding a shared network exposes that along with everything else the first limitation names.
- **`send` takes a complete body** — it suits a document, not a stream; a streaming owner that wants coding has to bring its own.
- **Socket options are fixed** — config selects the bind host and port, while backlog and other socket settings remain internal until a deployment needs them.
