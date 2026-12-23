# @neo/web-fetch-browser

A `WebFetchProvider` (id `browser`) for the harness [web capability seam](../web/README.md) that has a headless Chromium load a URL and returns the page's HTML after its scripts ran. The browser runs in a container that has no route to the host, to the local network or to any other private address; its only way out is an egress proxy this package also ships, which refuses every destination that is not a public address on port 80 or 443. [`@neo/tool-web`](../tool-web/README.md) asks this provider for a second reading of a page whose first reading, by plain HTTP, found next to no text.

Nothing here is on by default. The base bundle does not mount this plugin, `@neo/web` names no fallback provider, and the containers are started by hand. With any of the three missing, `web_fetch` behaves as it does without this package.

This is an **implementation** package: it registers a provider into `ctx.web`; it does not own the `ctx.web` key and it registers no model-facing tool. It is a function/namespace plugin (`inject: ['web']`).

## What runs where

```text
NEO process (host)                 neo-browser-render (container)        neo-browser-proxy (container)
  @neo/tool-web                      render service + Chromium             egress proxy
    -> ctx.web.fetchFallback           one fresh browser context             resolves the name itself,
      -> BrowserFetchProvider          per request                           refuses non-public addresses,
         URL checks, then  --Unix socket-->  POST /render  --HTTP proxy-->   connects to the checked address  --> public web
                                   network neo-browser-internal          networks neo-browser-internal
                                   (internal, host has no address)       and neo-browser-egress
```

| Piece | Where | Source |
|---|---|---|
| Provider | the NEO process | `src/provider.ts`, `src/render-client.ts` |
| Render service | container `neo-browser-render` | `src/render-service.ts`, `src/renderer.ts` |
| Egress proxy | container `neo-browser-proxy` | `src/egress-proxy.ts`, `src/egress-policy.ts` |
| Container entry | both containers, one file (`lib/bin.js`) | `src/bin.ts`, `src/service-config.ts` |
| Images, networks, scripts | the host | `docker/` |

The provider opens no network connection. It talks to the render service over a Unix domain socket in a directory bind-mounted into the render container, which is the only thing the host and that container share. The render container is attached to one Docker network, created `internal` and with the gateway mode `isolated`, so the host has no address on it. The proxy is attached to that network and to an ordinary bridge.

## Config

| Key | Default | Meaning |
|---|---|---|
| `socketPath` | required | Absolute path of the render service's socket, at most 100 bytes. |
| `timeoutMs` | `10000` | Budget of one fetch: the address check, the render and the reply. An integer from 1500 up. |
| `maxResponseBytes` | `5000000` | Most bytes of HTML read from the service; a longer document is cut and marked truncated. |
| `maxUrlLength` | `2048` | Longest request URL, and longest URL a page may end on. |

A deployment enables the provider in its patch layer (`cordis.patch.yml`). A patch replaces a row's whole `config`, so the `web` row restates what the bundle sets:

```yaml
- id: web
  config:
    searchProvider: searxng
    fetchProvider: http
    fetchFallbackProvider: browser
- insert:
    - id: web-fetch-browser
      name: '@neo/web-fetch-browser'
      config:
        socketPath: /home/neo/.local/state/neo-browser/run/render.sock
```

The provider is *available* when `socketPath` is a socket (a symbolic link to one does not count). `neo-browser.sh down` removes the socket, so the provider is unavailable while the containers are stopped. A service that ended without removing its socket (killed, or out of memory) leaves the file until it starts again: a fetch in that time fails as unreachable. Either way `web_fetch` returns its first reading.

The default budget is derived from the tool call's: `web_fetch` has 30 seconds, keeps 1 second to return and promises the extraction of the rendered page the same 15 seconds as the first page's, which leaves 14 for both fetches. The first reading of a page that needs the browser took 0.9 to 1.6 seconds in the measurements of [the Agent Note](../../../.agents/notes/implemented/architecture/2026-12-23-web-fetch-browser-fallback.md), so 10 seconds here fits with room. `@neo/tool-web` gives the provider the smaller of this budget and what is actually left; when less than 2 seconds are left it does not ask.

## What a fetch does

1. The URL passes `validateFetchUrl` of `@neo/web-fetch-http` (http or https, no credentials, bounded length) and its private-address check: a literal address is classified, a name is resolved and every answer classified. This check refuses the plain case before a browser is used; the proxy is what enforces the rule, for this URL and for every request the page makes.
2. The provider sends `POST /render` with the URL and a time budget (its own budget less the time already spent and half a second for the reply).
3. The render service opens a new browser context, loads the URL, waits until the document is parsed and then, for at most 3 seconds, until the network has been quiet for half a second, and reads the document as HTML. It closes the context.
4. The provider checks the URL the page ended on: http or https, and the same host as the one requested (the rule `@neo/web-fetch-http` applies to redirects). A page that ended elsewhere is refused with `WEB_REDIRECT_BLOCKED`.
5. The result is an HTML body with the final URL and the HTTP status of the last document the top frame loaded.

Failures are `WebError`s: `WEB_BLOCKED_URL` (the URL itself, or a plain-HTTP document whose destination the proxy refused), `WEB_FETCH_TIMEOUT`, `WEB_REDIRECT_BLOCKED`, `WEB_INVALID_URL`, `WEB_ABORTED`, and `WEB_PROVIDER_ERROR` for everything else (service unreachable, busy, navigation failed). A destination the proxy refuses over HTTPS is in that last group: the browser reports a tunnel the proxy would not open as a failed navigation and does not show the proxy's answer. The name lookup of step 1 cannot be cancelled, so a resolver that does not answer can hold this provider past its own budget; `@neo/tool-web` stops waiting at its deadline regardless.

## The render service

One HTTP server on the Unix socket: `POST /render` with `{ "url", "timeoutMs" }`, and `GET /health`. A page comes back as the HTML body with its status, final URL and truncation flag in headers; a failure as a small JSON object with one of `invalid_request`, `blocked`, `busy`, `timeout`, `navigation_failed`, `aborted`, `internal`.

| Bound | Default | Variable |
|---|---|---|
| Renders at once | 2 | `NEO_BROWSER_MAX_RENDERS` |
| Renders waiting for a slot | 8 (more are refused as `busy`) | `NEO_BROWSER_MAX_WAITING` |
| Longest render, whatever the request asks | 60 s | `NEO_BROWSER_MAX_RENDER_MS` |
| Most bytes of HTML returned | 5 000 000 | `NEO_BROWSER_MAX_HTML_BYTES` |
| Wait for a quiet network after the document is parsed | 3 s | `NEO_BROWSER_SETTLE_MS` |
| Time a context has to open or close, after its render ended, before the service ends itself | 5 s | `NEO_BROWSER_CLOSE_GRACE_MS` |

The compose file passes each of these variables on when it is set in the environment of `neo-browser.sh`.

Every render gets a browser context of its own, closed when the render ends: no cookie, stored value or cached response passes from one page to the next. Downloads are refused, service workers are blocked, no permission is granted, images, media and fonts are not requested, and a window the page opens is closed. A caller that hangs up ends its render. The wait for a quiet network stops half a second before the budget ends, so that a page that never goes quiet is still read; a page that moves to another document while it is read fails instead of being returned with the status of one document and the HTML of another. The service logs one JSON line per render with the status, the byte count and the duration, and never a URL or a host name; a fault of its own is logged by the name and code of the error, never its message.

Chromium runs with its sandbox on. The service refuses to start when the browser cannot start that way; it never falls back to `--no-sandbox`. Chromium is started with the proxy for every scheme and with `<-loopback>` as its bypass list, which removes the built-in rule that sends `localhost` direct; with QUIC off and WebRTC limited to proxied transports, since both are UDP; and with its own name resolution turned off, since the proxy resolves.

## The egress proxy

An HTTP proxy that serves plain-HTTP requests in absolute form and `CONNECT`, to the browser container alone.

- **It decides on the address, not the name.** It resolves the host itself, refuses the request when any answer is not a public IPv4 address, and connects to the address it checked. There is no second resolution, so a name cannot answer with a public address for the check and a private one for the connection.
- **The list of non-public ranges is `isBlockedAddress` of `@neo/web-fetch-http`,** bundled into the container's file from that package: loopback, private, link-local (which holds the cloud metadata address), shared address space (100.64.0.0/10, which a tailnet uses), multicast, reserved, and the IPv6 forms of each. The start script adds every address of the host and the documentation ranges as an extra deny-list (`NEO_BROWSER_PROXY_DENY`), read when the containers are created.
- **IPv6 destinations are refused,** literal or resolved. The proxy's network has no IPv6.
- **Ports 80 and 443 only.** The ports of databases, mail and remote shells are closed on public hosts too. The process reads another list from `NEO_BROWSER_PROXY_PORTS`; the compose file does not pass that variable on, and the self-test fails a pair whose proxy serves another port.
- **A redirect is not followed by the proxy.** The browser follows it with a new request, which is judged like any other.
- **Requests are parsed by Node's HTTP server in its strict mode,** and a plain-HTTP request is written again from its parsed parts, with its body framed by the proxy, on a connection used for that request alone. A request with two lengths is rejected. A client connection serves one request at a time: a second one sent before the first is answered is refused, a `CONNECT` sent then closes the connection, and the connection to the destination is closed with the client's.
- **An answer no HTTP response may carry does not reach the browser.** A status code below 100 is answered with 502, and the reason phrase of the destination is not passed on.
- **It is not an open proxy.** It listens only on its address in the internal network and closes, unanswered, a connection from any address but the browser container's.
- **Bounds:** 256 connections, 16 KiB of request headers, 10 s to send them, 10 s to connect, 30 s idle, 120 s and 64 MiB per connection (`NEO_BROWSER_PROXY_MAX_CONNECTIONS` and the variables beside it in `src/service-config.ts`, which the compose file passes on when set).

An answer the proxy wrote itself carries a `Proxy-Status` header (RFC 9209); the render service reads it to report a refused plain-HTTP page as `blocked`. The proxy logs counters once a minute: how many requests it served and refused, by reason and port, and never a host.

## Threat model

The page is hostile. Its HTML, its scripts and everything they load were written by someone who wants to reach what this host can reach: the model server and NEO on loopback, the services listening on the host's other addresses, the local network, the tailnet, other containers, the cloud metadata address. The model that asked for the page may itself have been steered into asking for a URL chosen by an attacker.

**What the browser can reach, and why not more.** The render container has one network interface, on a network Docker created `internal` (no route out) with the gateway mode `isolated` (the host takes no address on the bridge, so the host is not on that network either). The only other machine on it is the proxy. From inside the container a connection to anything else fails before it leaves: the isolation self-test tries the Internet by address and by name, every address of the host on every port it listens on, other containers, and DNS servers. The browser is also told to use the proxy for everything, but that is configuration; the missing route is what holds if the browser is made to ignore it.

**What the proxy enforces.** Everything the browser sends out goes through the checks listed above. A page can therefore reach public web sites on ports 80 and 443 and nothing else. It cannot reach the host by any of its addresses, even a public one, because the start script puts them all on the deny-list.

**What the containers bound.** Both run as an unprivileged user, with every capability dropped, `no-new-privileges`, a read-only root filesystem, no swap, and limits on memory (2 GiB and 256 MiB), CPU (2 and 1) and processes (512 and 64). The render container's only writable places are a 512 MiB temporary filesystem, its shared memory, and the socket directory. Its seccomp profile is Playwright's, which allows the system calls Chromium's sandbox needs to create user namespaces, plus one rule that lets `chroot` through without a capability; with that, Chromium builds its sandbox with no capability at all. A page that loops forever is ended at its time budget and uses at most the container's CPU share until then.

**What is not defended.**

- **A browser exploit that also escapes the container.** An exploit of the renderer lands in Chromium's sandbox; one that escapes that lands in the container, as an unprivileged user with no capability, where it can use the proxy like any page and write to the socket directory. Reaching the host from there takes an exploit of the kernel or of the container runtime, which this design does not address. It would arrive as the user NEO runs as, and the start script needs that user to manage Docker, which on an ordinary Docker Engine is enough to become root.
- **The socket directory.** It is writable from the render container. A compromised container can fill the filesystem it is on, and can replace the socket: with a server of its own, which gains it nothing a hostile page did not already have (returning HTML of its choice), or with a link to another Unix socket on the host. The provider refuses a link when it checks availability, but a swap after the check would make it send its `POST /render` to that socket. The reply would be treated as a failed render.
- **The proxy container is on an ordinary bridge.** At the network level it can reach the host and the local network; only its own policy stops it. A bug in the proxy, which parses requests written by a hostile page's browser, would expose them. A host firewall rule for the proxy's bridge is the second layer this design cannot add without root (see below).
- **Public addresses that lead back inside.** The public address of the site's own router is public like any other. If it forwards port 80 or 443 inward, or answers differently from inside, add it with `NEO_BROWSER_EXTRA_DENY`.
- **Names.** The proxy resolves any name a page asks for, through the host's resolvers. A page can make DNS queries of its choice, and can tell from timing whether a name resolved. A name that resolves to a private address is refused, but that it exists is learned.
- **Content that imitates the harness.** Rendered HTML is hostile text like any fetched page. It goes through the same extraction and reaches the model in the same framing as a plain fetch; nothing here adds to that.
- **What the browser does on the public web.** A page can make the browser send requests to other public sites. The context is new for each render, so those requests carry no cookie and no credential.

**The firewall rule this design would add with root.** Not needed for the isolation above, which the self-test verifies without it; it is defence in depth for the proxy container. As root, once:

```bash
iptables -I DOCKER-USER -i neo-browser-egr -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,169.254.0.0/16 -j DROP
iptables -I INPUT -i neo-browser-egr -j DROP
```

The first drops what the proxy container forwards to private ranges; the second drops what it sends to the host itself. Neither rule was run on the reference host, since both need root: run `neo-browser.sh selftest` after adding them. If the proxy then stops resolving names (Docker's resolver may send the proxy's questions from the container's side of the bridge), insert a rule above the second that accepts port 53 to the host's resolver. Neither rule survives a reboot unless saved.

## Running the containers

`docker/neo-browser.sh` does everything, as the user NEO runs as, never as root:

```bash
pnpm run build:lib                                        # builds lib/bin.js, the file both images run
packages/web/web-fetch-browser/docker/neo-browser.sh build      # the two images, from pinned base images
packages/web/web-fetch-browser/docker/neo-browser.sh up         # start, then run the isolation self-test
packages/web/web-fetch-browser/docker/neo-browser.sh status     # containers, memory, socket, images
packages/web/web-fetch-browser/docker/neo-browser.sh selftest   # the self-test again, any time
packages/web/web-fetch-browser/docker/neo-browser.sh test       # functional test on a second, throwaway pair
packages/web/web-fetch-browser/docker/neo-browser.sh down       # stop and remove containers and networks
```

`up` leaves the containers running only when the self-test passes. Every other way out of it (a service that did not start, a self-test that failed, an interrupt, a closed terminal) removes the containers and the socket, and the provider stays unavailable. Name the provider in NEO's configuration only after `up` has passed on that host. The containers restart with the host (`unless-stopped`), with the networks and options that passed; the self-test does not run again by itself. The socket directory defaults to `~/.local/state/neo-browser/run`; `NEO_BROWSER_RUN_DIR` moves it. It is mounted into the browser's container, so `up` refuses a directory that is a link or holds anything but the socket. `down`, `status` and `logs` do not ask for that: a file the container left there cannot keep the containers from being stopped.

The render image is the official Playwright image at a pinned release, by digest, with `playwright-core` at the same release installed from a lockfile; the proxy image is `node:26-alpine`, by digest, with nothing installed. `tests/pins.spec.ts` keeps the four places that name the Playwright release in step (this package's `package.json`, the image's package file and its lockfile, and the Dockerfile). Every container, network and image name starts with `neo-browser`.

**The isolation self-test** (`docker/selftest.mjs`) runs on the host against the running containers and prints one line per check. From inside the render container it tries, and expects to fail: the Internet by address and by name; every IPv4 address and every global IPv6 address of the host, and the link-local IPv6 address of the internal bridge, on every port the host listens on (read from `ss -ltn`) and on 22, 80, 443, 3080 and 8080; `host.docker.internal`; other containers; DNS servers. For everything outside the container an attempt has to end because there was no route for it: a refused connection means the packet arrived, and one that ended by time may have left, so both fail the check (an attempt may end by time only on the browser's own network, at an address no machine holds). A DNS question to any server but Docker's own resolver has to end without a server reached, and the same question sent as one UDP datagram has to fail at the send. Through the proxy it expects a public site to answer and every private, loopback, link-local, shared, unique-local, IPv6 or documentation destination, every name that resolves to one, every IPv4 address of the host (which is what shows that the proxy applies the list the start script gives it), and every other port to be refused with the reason the proxy gives for that kind of destination. It checks that the host and other containers cannot use the proxy, and reads from the proxy's kernel that it listens on its address in the browser's network and on no other. It starts a second browser inside the render container with the options the service uses and has a page try `fetch()`, `<img>`, WebSocket and navigation on the host's services; each `fetch()`, `<img>` and navigation has to end in the proxy's refusal as the browser saw it on the wire, so that a request the browser never made fails the check, and each WebSocket has to fail to open. It opens one unused port on the host for the time of the run, requires that nothing reached it, then shows that an ordinary container does reach it and that the port counted exactly that one connection, that the same container connects to the Internet and gets DNS answers over the same probes, and requires that nothing reached the port afterwards either. A control that fails is a failed self-test: what the browser container could not do would then prove nothing. It ends with the containers' bounds as Docker reports them, and with the browser's sandbox as the kernel shows it: processes of the browser in a user and network namespace of their own.

**The functional test** (`docker/functional-test.mjs`) starts a second pair of containers under the names `neo-browser-test-*`, with a local web server as the only site, and removes them afterwards. It covers a page built by JavaScript, a page that tries to reach the host, redirects to private and public targets, a page that never finishes, a page past the size cap, state between two visits, images and fonts, downloads, pop-ups, more renders at once than the limit, a page whose script never returns, and a site that answers with a status line no HTTP response may carry. The test pair's network is a documentation range that its proxy does not refuse, which is what lets a local server stand in for the public web; the live pair's proxy refuses that range.

## Model Experience

Indirectly, through [`@neo/tool-web`](../tool-web/README.md). When the second reading succeeds, the model receives the page's text in the same `web_fetch` result shape as always, with the URL the page ended on and its status. When it does not (the provider is unavailable, the service is busy, the page is blocked, slow, or no better than the first reading), the model receives the first reading unchanged. A failure of the provider is logged on the host as a warning; a second reading that was simply no better is not logged. No tool description, parameter, output schema or system-prompt text is contributed or changed by this package.

#### KV Cache effect

No direct invalidation; this package contributes nothing to the request prefix.

## Known Limitations and Deferred Work

- **Sites behind an interactive anti-bot challenge stay unread.** The browser identifies itself honestly (`HeadlessChrome` in its `User-Agent`) and uses no evasion. On 2026-12-23 `www.npmjs.com/package/left-pad` and `stackoverflow.com/questions/11227809` answered it with the same challenge page a plain client gets, and waiting 25 seconds did not change that.
- **No IPv6.** A site that publishes only IPv6 addresses cannot be read.
- **Ports 80 and 443 only.** A page on another port is refused by the proxy, though the plain provider reads it.
- **A page that ends on another host is refused,** as the plain provider refuses a cross-host redirect. That includes sites that send a browser to a login or consent host.
- **Only the HTML is returned.** Text in a canvas, in a PDF the page embeds, or loaded after the 3-second wait for a quiet network is not there. Frames are returned as their elements, not their documents.
- **One browser for all renders.** Each render has its own context, but a crash of the browser ends the renders in flight; the next request starts a new browser.
- **Some checks of the self-test depend on public services that are not ours** and are skipped, saying so, when those do not do their part: the redirect check (`postman-echo.com`, skipped when it does not redirect or cannot be reached) and the checks of a public name that resolves to a loopback or private address (`localtest.me` and `nip.io`, through the proxy, in a page and through the service; skipped when the name does not resolve, which a resolver that filters private answers causes every time). A skipped check does not fail `up`. The functional test has the redirect check against its own server, and the unit tests have the name checks against a resolver of their own.
- **The self-test needs a host where an ordinary container reaches the host's ports, the Internet and a public DNS server.** Its controls fail otherwise, and `up` then refuses to leave the containers running.
- **The proxy's list of this host's addresses is read when the containers are created.** After the host gains an address (a new interface, a new tailnet address), run `down` and `up` again.
- **A page can make its own render report `blocked`** by answering 403 with a `Proxy-Status` header in the proxy's name. The proxy cannot remove it from an HTTPS answer. The effect is the one a site has by refusing the request.
- **The socket exists while the self-test runs.** On a host where the provider is already enabled, a later `up` makes the provider available for the time the self-test takes, before its verdict. Stop NEO's use of the fallback first (or accept that window) when the Docker Engine or this package's `docker/` files changed. The script removes the containers on every way out before the verdict, but it cannot remove them when it is itself killed outright (`kill -9`, a power loss): run `down` after that.
- **The socket directory is trusted to be a directory only NEO's user can enter** (mode 700). The scripts create it so; they do not verify one that already exists with wider permissions beyond applying that mode.
- **The Chromium sandbox needs unprivileged user namespaces inside the container.** A host whose kernel or AppArmor policy forbids them will not start the render service. That is deliberate; there is no switch to run without the sandbox.
- **`gateway_mode_ipv4: isolated` needs a Docker Engine that knows it.** It was verified on Docker Engine 29.10.1; the self-test fails on an engine that leaves the host an address on the internal bridge.
