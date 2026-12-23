# Agent Note: `web_fetch` follows a redirect that stays on the same host

Status: implemented

## Problem

The fetch provider followed a redirect only within one origin: same scheme, host name and port. The [web capability seam](2026-06-24-web-capability-seam.md) set that rule so that every new origin takes a new tool call, "and therefore a fresh provider/permission decision". In practice the rule mostly refused redirects that go nowhere new. Of 24 refused redirects among the direct `web_fetch` calls in one deployment's logs (105 logs, 2026-08-17 to 2026-12-22), 12 only changed `http` to `https` on the same host, 7 only added or dropped `www.`, and 5 went to another host. Each of the first 19 cost a failed call and a second one to the URL the error named, for a page the model had already asked for.

## Decision

A redirect is followed automatically when its target is the same host as the URL that answered with it. `staysOnSameHost` in `packages/web/web-fetch-http/src/policy.ts` replaces `isSameOrigin` and accepts three cases: the same origin, as before; a host name that gains or loses one leading `www.` label, with scheme and port unchanged; and an upgrade from `http` to `https` when both URLs are on their scheme's default port, alone or together with the `www.` change. Everything else is refused with the message the provider already used, `cross-origin redirect to <origin> is not followed automatically; retry against that URL directly`: a downgrade to `http`, another host name (another subdomain, or two `www.` labels), and any port change that is not the default-port upgrade.

Nothing else about a hop changed. The target is validated as a request URL (http or https, no credentials, bounded length), the loop runs the private-address pre-flight on it, the pinned dispatcher validates the address its socket connects to, and the hop counts against `maxRedirects`, so `maxRedirects: 0` still follows nothing.

The relaxation keeps what the same-origin rule was for. The rule exists so that a request the model made to one party is not silently answered by another, and so that a decision made about one target is not spent on a different one. `http://example.com`, `https://example.com` and `https://www.example.com` are one party under any naming a person or a policy uses for a site: the operator of the bare name controls `www`, and the `https` origin of a host is the same host over an authenticated channel. A redirect to any other name, including a sibling subdomain that may be run by someone else, still takes a new call. The request carries no cookie, credential or body, so following discloses nothing to the target beyond the path the first response chose.

The tree was checked for a per-host decision this could bypass. No shipped plugin makes one: `@neo/user-approval`, `@neo/permission-presets` and `@neo/sandbox-policy` decide on sandbox mode and approval policy and never read a URL; `@neo/tool-web` requests no approval; outside `packages/web` the name `web_fetch` appears only in presentation types, the client's result cards and documentation comments, none of which decides anything. The one path that can carry such a decision is a deployment's own `tools/pre-execute` listener or a Claude Code or Codex hook, which receives the tool name and arguments: it decides on the URL the model sent and does not see a followed hop. That was already true for a same-origin redirect to another path. What is new is that a policy distinguishing `example.com` from `www.example.com`, or `http` from `https`, on one site no longer sees the second form; such a deployment sets `maxRedirects: 0`.

## Alternatives considered

- **Follow any redirect within the same registrable domain** (`a.example.com` to `b.example.com`). It needs the public-suffix list to know where a site ends, and sibling subdomains are often separate parties (hosted pages, customer subdomains). Only `www.` is a universal alias of the bare name.
- **Follow every redirect and report the final URL**, as browsers and most HTTP clients do. This is the decision the seam note rejected: one tool call could end on any host, including one the model would not have chosen to contact, and the 5 logged cross-host redirects do not justify it.
- **Rewrite `http` to `https` before the first request.** It fails on the hosts that serve only `http`, which reconnaissance meets often, and hides from the model that the target redirects.
- **Allow the upgrade across explicit ports** (`http://host:8080` to `https://host:8443`). No logged redirect did that, and a different port is a different service; it stays a new call.
- **A config switch for the old rule.** `maxRedirects: 0` already turns following off, and no deployment has asked for same-origin-only as such.

## Consequences

- The 19 logged upgrade and `www.` redirects would have succeeded in one call. The result's `url` is the final URL, as it was for same-origin redirects, so the model sees where the content came from.
- A redirect chain can now cross between the `http` and `https` origins of a host and between its bare and `www.` names; every hop is resolved and checked against the private-address deny-list, so a `www.` name that resolves to an internal address is refused with `WEB_BLOCKED_URL` before any request to it.
- A tool-call policy keyed on the exact requested URL no longer bounds the scheme or the `www.` form of the response's origin. This is documented in the provider README's limitations.
- A future permission or engagement-scope check on `web_fetch` must treat the bare and `www.` names of a host as one target, or run with `maxRedirects: 0`.
