# Agent Note: The browser that renders pages runs in a container that can reach only an egress proxy

Status: implemented

## Problem

The [fallback fetch provider](2026-12-23-web-fetch-browser-fallback.md) needs a real browser: Chromium, loading a URL the model chose and running whatever scripts the page brings. The hosts NEO runs on keep services on addresses that have no other protection than not being reachable from outside: the model server and NEO itself on loopback, other projects' containers on Docker bridges, the local network, a tailnet. `@neo/web-fetch-http` keeps a plain fetch away from all of that with one check per connection, because it makes every connection itself. A browser makes its own connections, hundreds per page, from code the page controls: `fetch()`, images, WebSockets, redirects, DNS prefetch, QUIC, WebRTC. A browser started on the host, or in a container on an ordinary Docker bridge, can reach every one of those services, and a page can make it try.

The deployment adds two limits. There is no root: the user is in the `docker` group and cannot add a firewall rule or change the daemon. And the feature must be droppable: when the browser is down or misbehaving, `web_fetch` must work as before.

## Decision

Two containers and a provider, in `packages/web/web-fetch-browser`.

**The render service** (`src/render-service.ts`, `src/renderer.ts`) runs in the container `neo-browser-render`. It drives Chromium through `playwright-core`, pinned to the release of the official Playwright image it is built on, by digest. It serves `POST /render` on a Unix domain socket in a directory bind-mounted from the host: the provider in the NEO process sends a URL and a time budget and gets the final URL, the status of the top document and the HTML. Each render has a browser context of its own; downloads, service workers and permission prompts are off; images, media and fonts are not requested; at most two renders run at once and eight wait.

**The egress proxy** (`src/egress-proxy.ts`, `src/egress-policy.ts`) runs in the container `neo-browser-proxy` and is the browser's only way out. For every request, plain or `CONNECT`, it checks the port (80 or 443), resolves the name itself, refuses when any answer is not a public IPv4 address, and connects to the address it checked. The list of non-public ranges is `isBlockedAddress` of `@neo/web-fetch-http`, bundled into the container's file from the dependency-free module `@neo/web-fetch-http/address`; the start script adds every address of the host and the documentation ranges. It serves the browser container's address alone, one request at a time on each connection, and bounds connections, header size, time and bytes. An answer no HTTP response may carry (a status code below 100) is replaced with the proxy's own 502: the destination writes those bytes, and the first version of the proxy ended on them.

**The topology needs no root.** The render container is attached to one Docker network, created `internal` (Docker gives it no route out) and with the bridge options `gateway_mode_ipv4` and `gateway_mode_ipv6` set to `isolated` (the host takes no address on the bridge). Without the second option the host keeps an address on the bridge, and a container reaches the host's services through it: a test container on such a network connected to the host's SSH port. The proxy is attached to that network and to an ordinary bridge. The control channel is the Unix socket, which is a file, not a network path: nothing is published and no address is shared between the host and the render container.

**Chromium is told the same thing the network enforces.** It starts with the proxy for every scheme and `<-loopback>` as its bypass list, which removes the built-in rule that sends `localhost` direct; QUIC off; WebRTC limited to proxied transports; and `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE <proxy address>`, so the browser resolves nothing itself. The exclusion is needed because that rule covers address literals too: without it the browser cannot find its proxy.

**Chromium's sandbox stays on.** Both containers run as an unprivileged user with every capability dropped, `no-new-privileges`, a read-only root filesystem, no swap, and limits on memory, CPU and processes. Chromium's sandbox needs to create user namespaces and to `chroot` inside them. Playwright's seccomp profile allows the first; it allows `chroot` only to a container that holds `CAP_SYS_CHROOT`, which this one does not. `docker/seccomp-chromium.json` is that profile with one rule added in front: `chroot` allowed unconditionally. The kernel still requires the capability in the caller's own user namespace, so the rule opens the call to a process that has become root of a namespace it created, which is what the sandbox does, and to nothing else. The service refuses to start if the browser cannot start sandboxed; there is no `--no-sandbox` path.

**The isolation is tested on the host, against the running containers.** `docker/selftest.mjs` reads the host's addresses and listening ports, and from inside the render container tries each of them, the Internet by address and by name, other containers and DNS servers; all must fail, and fail for want of a route: a refused connection would mean the packet arrived, and one that ended by time that it may have left. Through the proxy it requires a public site to answer and every non-public destination, every name resolving to one, and every address of the host, and every other port to be refused with the reason the proxy gives for that kind of destination. It starts a second browser in the render container with the service's own launch options and has a page try `fetch()`, `<img>`, WebSocket and navigation on the host's services. Each of the page's attempts has to show the proxy's refusal on the wire. It opens an unused port on the host, requires that nothing reached it, shows that an ordinary container reaches it and the Internet with the same probes and that the port counted that one connection, and requires that nothing reached it afterwards; a control that fails is a failed run, because what the browser container could not do would then prove nothing. It checks the sandbox as the kernel shows it: browser processes in a user and network namespace of their own. `neo-browser.sh up` runs it and removes the containers and the socket on every way out before it has passed, an interrupt included, which leaves the provider unavailable.

**Nothing is on by default.** The base bundle does not mount the plugin and names no fallback provider. The provider is available only while its socket exists.

## Threat model

The page is hostile and wants to reach what the host can reach. The model may have been steered into asking for it.

| Layer | What it stops | What is left if it fails |
|---|---|---|
| The provider's URL checks (`validateFetchUrl`, `assertPublicHost`) | A request for a private address or name, before a browser is used | The proxy refuses the same request |
| Chromium's flags | The browser trying anything but the proxy | The network has no route for what it tries |
| The internal, isolated network | Any connection from the render container except to the proxy | Nothing: this is the layer the design rests on, and the one the self-test attacks |
| The egress proxy's policy | Destinations that are not public, ports other than 80 and 443, names that change their answer | The proxy container's network reaches the host and the local network |
| Chromium's sandbox | A compromised renderer reaching the container | The container: unprivileged, no capability, read-only, bounded |
| The container | A compromised browser reaching the host | A kernel exploit is out of scope |

Not defended: an exploit chain that leaves the container (it would arrive as the user NEO runs as, who manages Docker and can therefore become root); a bug in the proxy, whose container has an ordinary route to the host (a root-owned firewall rule on its bridge would be the second layer, and is given in the package README); the socket directory, which a compromised render container can fill or in which it can replace the socket; a page that uses its whole time budget and CPU share; DNS queries of the page's choice through the proxy's resolver; and content that imitates harness text, which is treated like any fetched page.

## Alternatives considered

- **Playwright in the NEO process, or a browser on the host.** The browser shares the host's network namespace and loopback. No flag makes that safe against a page that controls the requests, and a renderer exploit lands in the process that holds the session data.
- **A container on an ordinary bridge with firewall rules.** That is the usual recipe and it needs root for `iptables`, here and after every rule flush. An `internal` network needs none.
- **`internal` without the isolated gateway.** Measured: the host takes the first address of the subnet on the bridge, and a container with every capability dropped connected to the host's SSH port on that address, while the host's other addresses and the Internet were unreachable.
- **No network at all (`--network none`) and the proxy reached through a second Unix socket.** It removes the bridge entirely, and needs a forwarder process inside the render container, since Chromium takes no Unix-socket proxy, and a directory shared between the two containers. The proxy would then serve whoever can open the socket instead of one source address. The isolated network gives the same reachability with less of our own code; this remains the next step if the bridge is ever found to leak.
- **Squid, tinyproxy or another existing proxy.** Each filters destinations by a list of its own, which would drift from the HTTP provider's, and whether the address it checked is the address it connects to depends on its resolver cache. The requirement is one deny-list shared with the HTTP provider and a connection made to the address that was checked; that is a few hundred lines over Node's HTTP server, which already parses strictly.
- **A DNS resolver for the browser's network.** Chromium sends names to its proxy and needs none. A forwarding resolver on the internal network would be a second way out of it, and one that carries data.
- **A TCP control port published on loopback.** A published port needs a network with a route to the host, which is the path this design removes.
- **`--no-sandbox`.** It leaves the container as the only thing between a compromised renderer and the host. The sandbox works without privilege once `chroot` is allowed, so there was no reason to give it up.
- **A hosted rendering service.** Every URL a session reads would go to a third party.
- **Rootless Docker, Podman or gVisor.** Each is a change to the host's container runtime, which this deployment does not allow.

## Consequences

- A host that runs the feature has two more long-lived containers: about 130 MiB and 20 MiB at rest, and between 214 and 550 MiB at most for the render container in two measurement runs over public pages, against a 2 GiB limit.
- The isolation is checked, not assumed: the self-test must pass on each host before the containers stay up, and it reads that host's own addresses and ports. A Docker Engine that ignores the isolated gateway mode, or a kernel that forbids unprivileged user namespaces in containers, fails there and the provider stays unavailable.
- The containers restart with the host without the self-test running again; the networks and options they restart with are the ones that passed.
- The browser cannot read what the proxy refuses: IPv6-only sites, ports other than 80 and 443, and anything on a private address, including a deployment's own internal sites. A deployment that sets `allowPrivateAddresses` for the HTTP provider does not get those pages through the browser.
- Updating Chromium means changing the Playwright release in four places that `tests/pins.spec.ts` keeps in step, and taking that release's seccomp profile with the one rule added.
- The proxy and the render service log counts, sizes and durations, never a URL or a host name, so their logs can be read without exposing what a session browsed.
