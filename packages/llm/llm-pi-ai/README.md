# @neo/llm-pi-ai

English | [中文](README.zh.md)

Generic multi-provider adapter for the harness LLM seam backed by [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai). One plugin instance owns a dict of provider profiles keyed by route; every request selects a profile with `GenerateOptions.provider` and resolves `GenerateOptions.model` against that route's configured catalog. A route naming an installed pi-ai provider inherits its endpoint, wire protocol, and model catalog as defaults and overrides them field by field; a route pi-ai does not ship is declared outright, so an OpenAI-compatible gateway, a self-hosted server, or a provider newer than the installed catalog is configuration rather than a code change.

The package root exposes the Cordis plugin contract, `PiAiAdapter`, and `supportedProtocols()`; profile resolution, catalog materialization, provider construction, replay conversion, and stream conversion remain package-internal.

## Config

Configure credentials, the model catalog, and deployment-specific transport settings per provider, keyed by the provider route itself. `apiKeyEnv` is a credential *reference* resolved per request, so no secret enters this file. Omitting it leaves the route unauthenticated, which for an installed catalog route means pi-ai's provider-native ambient discovery; a configured reference that resolves to nothing fails the request with `MISSING_CREDENTIAL` instead, because falling through would authenticate with whatever unrelated key the environment happens to hold. One credential serves every model on its route.

```yaml
- id: llm
  name: '@neo/llm-pi-ai'
  config:
    providers:
      # Catalog route: endpoint, protocol, and models all come from pi-ai.
      openai:
        apiKeyEnv: OPENAI_API_KEY
        baseURL: https://proxy.example.com:8443
        reasoning: high
        retryPolicy:
          mode: normal
          maxRetries: 3
          backoff:
            initialDelayMs: 500
            maxDelayMs: 10000
            jitterRatio: 0.1
      # Catalog route with its catalog narrowed to one model and that model's
      # capacity corrected; every unset field still comes from the catalog.
      anthropic:
        apiKeyEnv: ANTHROPIC_API_KEY
        streamIdleTimeoutMs: 300000
        models:
          - id: claude-sonnet-4-5
            contextWindow: 200000
      # Catalog route with one model reshaped in place; the rest of the
      # catalog keeps serving (a models list would replace it instead).
      zai:
        apiKeyEnv: ZAI_API_KEY
        modelOverrides:
          glm-5.2:
            reasoningEfforts:
              off:
              high: high
      # Hand-declared route: pi-ai ships nothing under this key, so the profile
      # supplies the whole provider.
      acme-gateway:
        displayName: Acme Gateway
        apiKeyEnv: ACME_GATEWAY_API_KEY
        api: openai-completions
        baseURL: https://gateway.acme.example/v1
        # Reasoning dialect for an endpoint whose URL pi-ai cannot recognize.
        compat:
          thinkingFormat: zai
        models:
          - id: acme-large
            name: Acme Large
            contextWindow: 65536
            maxTokens: 4096
          - id: acme-think
            name: Acme Think
            contextWindow: 262144
            maxTokens: 32768
            # key = selectable level, value = its wire spelling; only off may
            # leave the value empty (supported, send nothing).
            reasoningEfforts:
              off:
              high: high
              max: ultra
```

The dict shape makes duplicate routes unrepresentable, and the pre-release array shape (with per-profile `provider` fields) fails load with migration directions. `providers` may also be empty or omitted entirely: the adapter then mounts **dormant** — zero routes, no extra catalog entries — and registers routes the moment the `llm-pi-ai:` settings section supplies profiles, dropping them again when it empties. Dormant or not, the plugin declares every installed catalog provider it offers in the configurable-provider directory (`ctx.llm.listConfigurableProviders()`, settings path `providers.<provider>`), joined with every route the current profiles declare, so configuration surfaces can offer the catalog before any route exists and can still address a hand-declared one. It offers each catalog provider it can authenticate with a key, minus the ones NEO deliberately does not offer (`UNOFFERED_CATALOG_PROVIDERS` in `src/catalog.ts`); a route a settings document already stores under a withheld provider keeps its entry, so it stays editable and deletable. Each entry carries `declared`: whether pi-ai ships nothing under that key. It follows the installed catalog, never the settings document, because narrowing a shipped provider's models stores a profile too and that route is still one pi-ai knows — only the adapter can tell the two apart, which is why the directory answers rather than leaving a surface to infer it. Which adapters exist is composition; which providers run can be entirely the user's settings document. Registration with `ctx.llm` is atomic: a collision with any provider route already owned by another adapter fails plugin loading without registering the remaining routes. Model ids are not lifecycle config; a model the route does not configure fails before any provider request with `LlmError('UNKNOWN_MODEL')`.

## Catalog resolution

A profile's `models` list *replaces* the route's installed catalog rather than extending it; omitting it (or leaving it empty) serves that catalog unchanged. Each entry defaults its unset fields from the installed model of the same `id`, so narrowing a catalog route to two models, correcting one capacity, or adding a model newer than the installed catalog are all one-line edits — but declaring any `models` list means every model the route should keep serving must appear in it, an entry of nothing but `id` being enough. The configurable entry fields are `id`, `name`, `contextWindow`, `maxTokens`, `reasoningEfforts`, and `compat`. Pricing and input modalities have no harness consumer and ride the installed entry or are absent.

`modelOverrides` reshapes individual installed-catalog models without that cost: each key is a catalog model id, each value the same fields a `models` entry takes with the id living in the key, and the rest of the catalog keeps serving untouched — "correct one model, keep the other thirty-seven" as a three-line edit. An override becomes that catalog entry's configuration, so capacities, efforts, and compat resolve through the same path with the same diagnostics and the same request-default semantics as a `models` entry. Overrides are only meaningful on a catalog route serving its catalog: one set beside a `models` list (which already replaces the catalog), on a hand-declared route (whose models are fully spelled in `models`), or naming a model the catalog does not describe is refused rather than skipped, because a silently unchanged model is a typo someone would otherwise hunt for.

### Per-model reasoning efforts

`reasoningEfforts` declares a model's selectable thinking levels: each key is a level selectors offer, its value the spelling dispatch sends on the wire, so `high: high` passes the canonical name through while `max: ultra` renames it for a gateway with its own vocabulary. Keys come from pi-ai's level set (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`); a level not declared is not offered. Omitting the field keeps the installed catalog entry's capability (a hand-declared model has none and does not reason); `false` declares a non-reasoning model, which is how a profile strips reasoning from a catalog model its gateway cannot serve; an empty declaration is refused rather than guessing between those two meanings.

The declaration translates to pi-ai's `Model.reasoning` + `thinkingLevelMap` with every level decided explicitly — undeclared levels are pinned unsupported rather than left to pi-ai's own defaulting, which is asymmetric (an absent key means "supported" for the five base levels but "unsupported" for `xhigh`/`max`) and which a profile author should not need to know. `off` is the one three-state key: left out, selectors offer no Off and an explicit Off request is refused — a request naming no effort still goes out without the parameter, so what the provider then does is its own default; declared with no value (`off:`), Off is offered and selecting it sends nothing — for the `zai` dialect an explicit `thinking: {type: "disabled"}` — which also covers a request naming no effort at all; declared with a value (`off: none`), that value goes on the wire as the effort parameter. There is no spelling for restoring a catalog map key to "unset": the declaration is the whole offer, so restate the catalog levels you keep.

### Reasoning-dispatch compat switches

How a thinking level travels — `reasoning_effort` alone, z.ai's `thinking` object plus effort, Qwen's `enable_thinking` flag, OpenRouter's nested `reasoning` object, and so on — is pi-ai's `compat.thinkingFormat`, which pi-ai guesses from the endpoint URL; a private gateway's URL says nothing, so a z.ai-dialect gateway would be spoken to in the OpenAI dialect with no way to correct it. `compat.thinkingFormat` and `compat.supportsReasoningEffort` are therefore configurable on the route (its models' default) and per model (winning per field), resolving model → route → installed catalog entry → pi-ai's URL-derived guess; setting a route-level switch shadows the catalog entry's value for every model on the route, and there is no spelling for handing a field back to the catalog short of restating its value. `thinkingFormat` accepts pi-ai's dispatchable formats except the two `chat-template` variants, which need `chatTemplateKwargs` this configuration does not expose. Both switches exist only on `openai-completions` — the other protocols carry their reasoning shape in the protocol itself — so a model-level switch elsewhere fails resolution, a route-level one skips models of other protocols, and a route with no `openai-completions` model at all is refused. The rest of pi-ai's compat surface (`supportsStore`, `maxTokensField`, …) stays auto-detected and is deliberately not configurable here.

A model neither the entry nor the installed catalog sizes takes the route's `defaultContextWindow` (262,144) and `defaultMaxTokens` (32,768), so a listing that discloses nothing but ids still yields a serviceable route. Both fallbacks are guesses by construction, which is why they are route fields a deployment whose gateway serves smaller models corrects once rather than constants buried in the adapter; the fallback sizes the model and never becomes a per-request cap.

Request modalities resolve entry `input` → installed catalog entry → route `defaultInput` (default `[text]`), the same order and the same fallback role the capacities above use. So a catalog model keeps the modalities the catalog records for it, and a narrower route default never strips them; a gateway whose *undescribed* models all take images declares `[text, image]` once at the route instead of on every entry. An entry's empty list means the same as an absent one — it describes a model accepting nothing, so it states no answer and resolution continues past it, which is what keeps a catalog model's own modalities when a `models` entry names it without declaring any. The route's may not be empty, since nothing sits below it to answer instead. `video` is declared in the same lists and resolves in the same order; [Video input](#video-input) states what else declaring it requires.

`[text]` is the absence of a declaration rather than a guess at the endpoint, which is why the fallback here is conservative where the capacity fallbacks are merely plausible. Nothing interrogates a gateway for what it accepts, and the two wrong answers do not cost the same: the harness refuses an image before it is attached when a model's modalities omit one, so under-claiming costs a refusal naming the model, while over-claiming admits an image the provider then rejects mid-turn — after the message is durable, which leaves the session repeating a request that cannot succeed.

Resolution still fails loud, naming the offending route and model, when a route cannot be served at all: a route the catalog does not ship needs `api`, `baseURL`, and a non-empty `models` list of uniquely-identified models. That resolution runs inside the section schema, so an unserviceable profile is refused **where it is written** — `settings.mutate` answers `settings-rejected` naming the route and model — rather than being stored and then quietly disabling every route in the namespace. The settings seam keeps a namespace's last good value for an already-stored section that fails, so this cannot strand a deployment. `api` accepts the protocols in `supportedProtocols()` and is only needed when the catalog cannot supply one: a model absent from the catalog inherits the protocol its shipped siblings agree on, so adding a model to a single-protocol catalog route restates nothing.

`baseURL` sets the endpoint of every model on the route, so private proxies such as `https://proxy.example.com:8443` remain supported; a catalog route that omits it keeps each catalog model's own endpoint. Naming `api` on a catalog route repoints the whole route at that protocol, which is how a deployment moves a provider between, say, Responses and Chat Completions.

`supportedProtocols()` is deliberately narrower than pi-ai's full streaming API set: it holds only the protocols a profile can *completely* describe with a key, an endpoint, and headers. Bedrock signs with SigV4 over AWS credentials and a region, Vertex needs a project, a location, and application-default credentials, Azure needs provider environment plus an api-version, and Codex authenticates through OAuth — offering those would hand back a route that cannot authenticate. Catalog routes still reach them through their own provider; only an explicit override is refused.

## Video input

A `video-watch` request carries one video for a model that takes video. The adapter sends the whole file inside the request body, base64-encoded, in the content part a llama.cpp server reads a video from:

```json
{
  "model": "acme-watch",
  "stream": true,
  "messages": [
    { "role": "system", "content": "You describe videos." },
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "Watch this clip." },
        { "type": "input_video", "input_video": { "data": "<base64 of the file>" } },
        { "type": "text", "text": "What happens at the end?" }
      ]
    }
  ]
}
```

Every other field of the body is the one pi-ai builds for any request. A request of any other purpose sends no video; [Where a video is accepted](#where-a-video-is-accepted) states the rule.

### Declaring a video model

A route declares video in two places: `video` in a model's `input` or in the route's `defaultInput`, and `videoInputMaxBytes` on the route, the largest file in bytes it sends.

```yaml
acme-gateway:
  api: openai-completions
  baseURL: https://gateway.acme.example/v1
  apiKeyEnv: ACME_GATEWAY_API_KEY
  videoInputMaxBytes: 8388608
  models:
    - id: acme-watch
      contextWindow: 262144
      maxTokens: 32768
      input: [text, image, video]
```

The declaration is checked when the profile is resolved, so one the adapter could not send is refused where it is written, with a message that names the route and the model:

- `video` on a model whose `api` is not `openai-completions` fails. That is the one protocol whose request body the adapter writes a video into. The check reads the resolved protocol of each model, so it also covers a video that reaches a model through `defaultInput` or `modelOverrides`.
- `video` on a model that does not also declare `text` fails. A video is always sent beside the text that asks about it, so a model that takes video and no text could be sent none. A model that declares `image` alone resolves as before.
- `video` without `videoInputMaxBytes` fails. The limit has no default: what a request body may weigh depends on the endpoint and on any proxy in front of it, which nothing here can interrogate. The file travels base64-encoded, so the body grows by four thirds of the file's size.
- `videoInputMaxBytes` that is not a positive integer fails.
- `videoInputMaxBytes` above 268435456 (256 MiB) fails. The file is sent base64-encoded inside one JSON request body, and that body is built as one string. The longest string the runtime builds is 2^29 - 24 characters and base64 takes four characters for every three bytes, so the encoding of a file of about 384 MiB alone reaches that length. 256 MiB encodes to two thirds of it and leaves the rest of the body the other third. The maximum is what the adapter can build; it does not say an endpoint accepts a body that large.

`videoInputMaxBytes` on a route where no model declares `video` is accepted and has no effect. The settings layers merge per key and cannot delete one, so a deployment whose composition sets the limit could not otherwise stop declaring `video` from the user layer.

pi-ai's modality union is `text | image`, so `video` never enters pi-ai's model descriptor. Resolution keeps it in a table beside the route's models, the way it keeps a configured output cap, and `listModels()` and `resolveModelInfo()` add it to `inputModalities`.

### Where a video is accepted

The adapter sends a video in one kind of request: one whose `GenerateOptions.purpose` is `video-watch`. A tool or service builds that request outside the conversation to ask about one clip.

In a request of any other purpose, and in one that names none, a `video` block is not model input. The adapter leaves it out the way it leaves out a `file` block: it checks nothing about the block, does not read its file, and sends the body the request has without it. The rule exists because content reaches a conversation through entries that do not filter block types: the prompt of the SDK server, the subagent prompt of the API proxy, and the content a dynamic tool's renderer returns. A `video` block that enters a session through one of them stays in its history. Leaving it out keeps every later request of that session going out, and keeps the file the block names from being sent to a provider.

In a `video-watch` request the video is sent from one position: a top-level `video` block of the last user message, the only video of the request, in a message whose other blocks are all `text` and hold some text. `stream()` rejects every other case with `LlmError('UNSUPPORTED_CONTENT')` before any provider I/O. The checks run in this order, and all but the last two run before the file is read:

| Case | Message |
|---|---|
| A video in any message but the last user message | `pi-ai video input must be in the last user message of the request; message 1 of 2 (user) carries one` |
| The request carries no video | `pi-ai video-watch request carries no video` |
| A video inside a tool result of that message | `pi-ai video input must be a top-level block of the last user message; a tool result in it carries one` |
| More than one video | `pi-ai video input is limited to one video a request; the last user message carries 2` |
| A block that is not text beside the video | `pi-ai video input is sent beside text only; its message also carries a "image" block` |
| No text beside the video | `pi-ai video input needs text beside it; its message carries no text` |
| An in-history `system` message after the video's message | `pi-ai video input must be in the last message sent with the user role; a system message follows it, and an in-history system message is sent with that role` |
| The model's protocol is not `openai-completions` | `pi-ai model "acme-read" speaks anthropic-messages; video input is sent on openai-completions only` |
| The model did not declare `video` | `pi-ai model "acme-read" does not support video input` |
| No attachment service is mounted | `pi-ai video input requires the durable attachment service` |
| The file's reference is larger than the route's limit | `pi-ai video input of 9000000 bytes exceeds the videoInputMaxBytes of provider "acme-gateway", 8388608` |
| The stored file is larger than the route's limit | The same message, with the size of the bytes read |
| The request body has no place for the video | `pi-ai video input could not be placed: the request body has no user message; the request was not sent` |

The image checks of any request run before these. A `video-watch` request that also carries an image is refused with `pi-ai model "acme-read" does not support image input` on a model that declares no `image`, and with `pi-ai image input requires the durable attachment service` when no attachment service is mounted, whatever the table says about its video.

The size is checked twice. The first check reads the attachment reference, so a file over the limit is never loaded. The second reads the bytes the store returned, which are what is sent, so the limit holds even for a store that does not verify its bytes against the reference.

A file the store cannot read ends the request before any provider I/O, with the store's message and the code `UNKNOWN`. The store's own code, such as `ATTACHMENT_CORRUPT`, does not reach the finish: the seam keeps the code of a `HarnessError` only, and the store's error is not one.

### How the video reaches the body

pi-ai's Context carries text and images, and its Chat Completions converter writes every non-text user item as an image. So the video's message goes through pi-ai as its text, and the video is written into the body pi-ai built. The adapter reads the file through `attachments.readFile()`, passing the caller's cancellation signal, and gives pi-ai an `onPayload` hook only for a `video-watch` request that passed every check; every other request is built exactly as before.

The hook is `withVideoParts()` in `src/video-payload.ts`, a pure function. It replaces the content of the last `role: "user"` message of the body with the message's parts in block order — each `text` block as a `text` part, the video as one `input_video` part — and returns a new body without mutating the one pi-ai built. Empty text blocks are left out, and control characters are removed as they are everywhere else in the request. An unpaired surrogate is handled differently from the rest of the request, with the same effect for the provider. pi-ai removes one from the text it converts, and the hook replaces one with U+FFFD: `"a\uD800b"` is sent as `ab` in a request without a video and as `a\uFFFDb` in the video's message. Both are well-formed, which is what a provider needs to parse the body.

A body the hook cannot write the video into makes it throw. Returning nothing would let pi-ai send the body as built, which holds the question without the video, and the model would answer about a clip it never received. A throw is the only result that stops pi-ai before it sends. pi-ai reports a hook's throw as an error that keeps the message and loses the code, so the adapter keeps the error the hook threw and raises it itself: the request ends in `UNSUPPORTED_CONTENT`, and nothing was sent.

## Dynamic configuration (settings + credentials)

The adapter reads its profiles through a thunk **once per operation** instead of freezing them at construction. The plugin registers the `llm-pi-ai` namespace on the optional `ctx.settings` seam with this same `Config` schema and its `cordis.yml` entry as the composition `base`, and because `providers` is a dict, the base and the user's `llm-pi-ai:` settings section merge **per provider**: a user can add a route, override one field of a composition route, or point a route at another proxy, all effective on the next request with no restart. Without a mounted settings service the entry config alone drives the adapter, unchanged.

Credentials resolve per stream call through `apiKeyEnv` and the optional `ctx.credentials` seam; without that seam, the adapter reads exactly the referenced environment variable. A profile naming no credential at all — and only that case — defers to pi-ai's ambient discovery. Every resolved key is trimmed and format-checked before use, so a value no HTTP header can carry is refused instead of surfacing as an opaque `fetch` `TypeError`; the refusal throws `LlmError('INVALID_CREDENTIAL')` naming the failing route and credential reference but never any part of the key. The route set and each route's captured retry policy are the registration-level facts: when either changes, the plugin replaces its registration atomically (same adapter instance, candidate set validated first), so a route another adapter already owns leaves the previous routes serving and reverting to a working configuration re-applies. Provider key order never counts as a change. A section this adapter could not serve is refused where it is written — the registered `validate` resolves the whole profile set, so `ctx.settings.mutate` rejects with the resolver's own error (the wire surface reports it as `settings-rejected`) and nothing is stored. A stored section that becomes unserviceable some other way — an external edit of `settings.yaml` — keeps the namespace's last good value at the settings seam and warns. The entry config itself still fails plugin load, and a route the llm registry refuses (one another adapter family already owns) is logged while the previously registered routes keep serving.

The adapter exposes each configured route's models through `ctx.llm.listModels(provider)`. This is provider-neutral selector metadata read from the same pi-ai `Models` collection the request path uses, so discovery does not create a second model registry. `ctx.llm.resolveModelInfo(provider, model)` performs that exact descriptor lookup once and returns its identity, context window, configured output cap, and selectable thinking levels, keeping authoritative metadata on the route-owning adapter rather than its consumers. A model's **configured** `maxTokens` becomes the seam's `defaultMaxTokens`, so a request that names no output cap carries the one the deployment chose; a value inherited from the installed catalog is the model's output *capability* and never becomes a request default on its own.

A model that carries reasoning metadata — from the installed catalog or from its entry's `reasoningEfforts` — exposes pi-ai's ordered `getSupportedThinkingLevels(model)` result without filtering or normalization, including `off` and the model-specific availability of `xhigh` or `max`. The Harness exposes each canonical pi-ai level as an opaque ID; provider/model wire spellings remain inside pi-ai's `thinkingLevelMap`.

A model **without** that metadata — a hand-declared one whose entry declares no `reasoningEfforts`, and a catalog model pi-ai marks as non-reasoning — exposes no `reasoning` at all. pi-ai reports such a model as supporting the single level `off`, but `off` is translated to *omitting* the reasoning option, which is byte-for-byte the request that naming no effort already produces: selecting it could not disable anything, so a provider whose own default is to think would keep thinking with `off` shown as selected. Reporting the capability as unavailable leaves a surface offering the provider's default and nothing that misrepresents it. The profile `reasoning` value, including `off`, is the deployment default when configured; omitting it preserves the provider default. Per-request `GenerateOptions.reasoningEffort` takes precedence, and a level absent from the exact model capability fails the REQUEST with `UNSUPPORTED_REASONING_EFFORT` before network I/O instead of being clamped. Describing a model never fails that way: the models under one provider disagree about which levels they accept, so `resolveModel` reports a profile level the exact model cannot take as no default at all rather than throwing. A throw there would take the whole provider out of every model catalog built over it — one mis-set profile field hiding even the models that do support the level — so a bad configuration surfaces where it is acted on, not where it is described. pi-ai's common stream options represent `off` by omitting `reasoning`.

Supported profile fields are `apiKeyEnv`, `displayName`, `api`, `baseURL`, `models`, `modelOverrides`, `compat`, `defaultContextWindow`, `defaultMaxTokens`, `defaultInput`, `videoInputMaxBytes`, `headers`, `reasoning`, `thinkingBudgets`, `cacheRetention`, `transport`, `timeoutMs`, `websocketConnectTimeoutMs`, `streamIdleTimeoutMs`, and `retryPolicy`. Each profile's optional retry policy is captured with that provider route; omission uses bounded normal defaults. The stream-idle interval is a positive finite Node timer delay, defaults to five minutes, and covers only an outstanding provider read, not consumer think time. Harness app attribution wins a conflicting configured header name.

The adapter forces pi-ai's SDK `maxRetries` to zero so one `stream()` call makes one provider request. The removed profile fields `maxRetries` and `maxRetryDelayMs` fail load instead of silently multiplying or hiding the separately composed agent-level retry budget. Idle expiry aborts the SDK's stable request signal and surfaces `TIMEOUT`; an earlier caller abort remains `ABORTED`.

## Endpoint interrogation

The plugin offers `ctx.llm.registerModelDiscovery('llm-pi-ai', …)`, which answers "which models can this provider serve?" for a route a configuration surface is editing or drafting. It is deliberately *not* a catalog refresh: nothing is stored, and the reply is candidates the surface offers for adoption. `settings.yaml` remains the only thing that decides what a route serves.

A request naming a route the **installed catalog ships is answered from that catalog**, with no network call: pi-ai's registry is the authoritative list for its own providers, and it carries the context windows and output caps a listing endpoint would not disclose. Such a route needs no `baseURL` at all. Only a route the catalog does not describe — a gateway, a self-hosted server — is interrogated over the wire, and one that names no endpoint is told to set one or enter its models by hand.

A draft carries the credential the user typed, if any; a route that already stored one shows a configuration surface only a redacted descriptor, so the interrogation resolves that route's `apiKeyEnv` rather than going out unauthenticated and reporting the endpoint's 401 as a wrong key. A typed key wins, being the one under test. Resolution happens only on the path that reaches the network, so a catalog route answers without touching credentials at all. A supplied or stored probe key is trimmed and format-checked the same way, so a value no HTTP header can carry is refused immediately as `LlmError('INVALID_CREDENTIAL')` instead of reaching `fetch`, where it would surface as an opaque `ByteString` failure indistinguishable from an unreachable endpoint.

Interrogation reads `openai-completions` and `openai-responses`, whose `GET /models` shape with bearer auth is the one a gateway, a self-hosted server, and the official endpoints all agree on. Azure is excluded despite its OpenAI lineage — it authenticates with an `api-key` header and requires an `api-version` query — and Codex uses OAuth; every other protocol answers `DISCOVERY_UNSUPPORTED` so the surface falls back to hand-entry instead of an authentication failure being reported as a provider with no models. The `baseURL` is treated as a prefix rather than a URL to resolve against, so a deployment path such as `https://gateway.example/openai/v1` keeps its segments.

Most listings disclose an id and nothing else; `context_window`/`context_length` and `max_output_tokens`/`max_tokens` are read when a gateway supplies them, entries without a usable id are skipped rather than failing the whole listing, and everything else the adopting surface still owes. The reply is read under a four-megabyte ceiling enforced on the bytes actually received — the endpoint is a URL the user typed, so a declared length is checked first but never trusted as the bound. An unreachable endpoint, a refused credential, a non-JSON body, and a body with no `data` array all fail with `DISCOVERY_FAILED` and a message naming the endpoint and, for a 401 or 403 alone, the credential. Cancellation during the body read surfaces as `ABORTED`, like a cancellation before the request went out.

## Provider/model routing and replay

Each resolution produces one **immutable** snapshot — the profiles plus a `createModels()` collection holding the `Provider` each route built — and every operation captures a whole snapshot before its first `await`. A configuration change builds a *new* collection rather than mutating the one in use: `Models.streamSimple()` resolves its provider lazily, when the stream is first consumed, which is after the credential await, so a mutated collection would let a request that started under one configuration finish under another or fail on a provider that no longer exists. This is what makes the seam's per-step call freeze (`llm.prepareCall()`) hold end to end — switching models mid-reply takes effect on the next step, never inside the one in flight. Requests reach their provider through `Models.streamSimple()`. A catalog route that keeps its catalog protocol **reuses** the installed provider with its model list replaced, because that provider owns API implementations this package cannot reconstruct — Bedrock loads its Smithy module through a separate entry point — so rebuilding it from parts would silently narrow which providers work. Every other route is built by `createProvider()` over the protocol table behind `supportedProtocols()`, whose entries are the same factories pi-ai's own provider factories use.

Credentials never enter that collection. The harness resolves a route's key through its own seam before the request reaches pi-ai and passes it as the request's `apiKey` option, which pi-ai treats as the highest-priority auth override; `Models` therefore holds no credential store, and the harness keeps its fail-loud reference semantics. A route naming no credential resolves as configured-but-keyless and leaves the requirement to the protocol, which is where it actually lives.

The selected model descriptor supplies the protocol implementation. This includes native API differences such as OpenAI models whose descriptor uses the Responses API rather than Chat Completions; the harness adapter does not hardcode endpoint selection by model name.

Successful assistant responses store a versioned, lossless-JSON replay state beside the provider and model that produced them. At request time, `LlmRuntime` passes replay state only when the historical provider route and target provider route are currently owned by this same `PiAiAdapter` instance. The adapter validates the state and restores pi-ai response ids and provider signatures even when the target provider or model changes; pi-ai then decides which metadata its target API can reuse. History without replay state is translated as foreign provider-neutral content and never impersonates a native pi-ai response.

If a listener rewrites assembled assistant content, the loop drops replay state before logging the message because its provider metadata no longer describes the content. Invalid versions, malformed metadata, provider/model mismatches between the message and replay state, and content/block mismatches fail explicitly with `LlmError('INVALID_REPLAY_STATE')`.

## Vocabulary differences

- pi-ai tool-call arguments are parsed objects; the harness stores raw JSON strings. The adapter parses input and re-stringifies output. pi-ai parses argument text that is not complete JSON with a truncating parser, which turns `{"command": "echo "hi" && rm -rf build"}` into `{"command":"echo "}`. The adapter therefore parses the streamed argument text of each completed call the way pi-ai does before truncating (strict JSON, then pi-ai's repair of raw control characters and invalid escapes inside string literals). When that text is not one JSON object and pi-ai's arguments equal its truncating parse of the same text, the call's `block-end` carries the text as streamed and the response ends in `finish {kind:'error'}` with code `INVALID_TOOL_ARGUMENTS` (retried by default policy) and no replay state. A call with blank streamed text is a call without arguments. A max-tokens cut keeps its `max-tokens` finish, so the assembler drops the incomplete call, and a response that already maps to a failure keeps that failure.
- pi-ai reports failures as in-stream error events; these map to `finish {kind:'error'|'aborted', failure}` chunks. Provider-specific error text distinguishes terminal `QUOTA` from transient `RATE_LIMIT`. When the message leads with an HTTP status, as pi-ai's SDK-backed providers render `<status> <body>`, the numeric status rules read only that status, and a leading `5xx` stays a retryable `SERVER` failure even when its body quotes another hop's `401`, rate-limit, invalid-request, or size wording; quota wording still maps to `QUOTA`. A `413` or an oversized-body message is a non-retryable `INVALID_REQUEST`. Text and usage signals evaluated against the resolved model's context window normalize overflow to `CONTEXT_WINDOW_EXCEEDED`. A terminal `stop` whose message carries no content blocks maps to a `finish {kind:'error'}` with code `EMPTY_RESPONSE` (retried by default policy) instead of a successful empty message.
- pi-ai folds reasoning tokens into output usage; there is no separate reasoning count to map.
- pi-ai's `off` thinking level crosses the Harness capability seam unchanged and becomes an omitted pi-ai common `reasoning` option at dispatch.
- `GenerateOptions.stop` is rejected with `UNSUPPORTED_OPTION` because pi-ai's common streaming UI cannot guarantee it across providers.

## App attribution

Every request carries the shared attribution header from @neo/llm's `attributionHeaders()`, merged through pi-ai's `headers` stream option. Provider-specific app-attribution headers are not synthesized. See [@neo/llm § App attribution](../llm/README.md#app-attribution-attributionts).

## Dependency weight

pi-ai installs several provider SDKs and lazy-loads the one selected by the catalog model. The dependency weight is isolated to this opt-in adapter package.

## Model Experience

### Provider request through pi-ai

#### What the model sees

The selected catalog model receives `GenerateOptions.system`, history, tools, and sampling fields supported by pi-ai's common streaming API. This package adds no prompt prose. Provider-native replay metadata is restored only when the adapter validates it for the historical content.

#### Token effect

Provider tokenization governs exact input. Conversion adds no model-visible text; replay metadata may let a native API reuse provider-side state.

#### KV Cache effect

Conversion preserves logical request order without adding text, while the selected provider's serialization and replay state determine reuse. Changing adapter instance, provider, model, or any upstream request token may prevent reuse from the first difference.

### Video in an auxiliary request

#### What the model sees

The last user message of a `video-watch` request arrives as content parts in the order of its blocks: each text block as a `text` part and the video as one `input_video` part that holds the whole file. This package adds no text. The model receives the file's own container and codec; nothing here transcodes, trims, or samples it. A `video` block in a request of any other purpose adds nothing to what the model sees: the block is left out and no text stands in for it.

#### Token effect

The server turns the video into input tokens, and the adapter counts none of them. Measured with the reference model on a llama.cpp server: a 40-second 360p clip cost 3,117 input tokens, and a 300-second 360p clip of 375 KB cost 22,357. The count was the same with the text before the video, after it, or on both sides. The video's tokens are spent on this one request: the answer returns to the caller as text, and the video enters no later request.

#### KV Cache effect

An auxiliary request shares no conversation prefix: its system prompt and its one user message belong to the caller that built it. What it does to the cached prefix of the conversation that waits on its answer, on a server with one slot, was not measured.

### Provider response

#### What the model sees

pi-ai events become harness reasoning, text, tool-call, usage, and finish chunks. The adapter passes parsed tool arguments to the harness as raw JSON strings. A response whose completed tool-call arguments were invalid JSON or not a JSON object fails with `INVALID_TOOL_ARGUMENTS` before tool dispatch: no tool runs with truncated arguments, the attempt adds nothing to model history, and the request is sent again under the default normal retry policy. An explicit `retryableCodes` list still controls recovery. When the retry budget is spent, the turn ends with that failure, which names the tool call and the JSON defect for the user.

#### Token effect

Generated content affects later inputs only after the loop records it. pi-ai folds reasoning tokens into output usage when the provider does not report them separately.

#### KV Cache effect

Recorded response content appends to the next request and does not invalidate its earlier reusable prefix. Unrecorded transport metadata and usage accounting do not affect cache identity.

## Known Limitations and Deferred Work

- **A provider that authenticates through OAuth alone is not offered** — pi-ai resolves OAuth from a *stored* OAuth credential, and this adapter builds its `Models` collection with no credential store and runs no login flow, so every request on such a route fails `Provider is not configured` before it goes out. The configurable-provider directory withholds them; `openai-codex` is the only one the installed catalog ships. A route a settings document already names keeps its entry so a configuration surface can edit or delete it, and `apiKeyEnv` still authenticates it with that key — which for Codex is a token that expires with nothing here to refresh it.
- **Provider-native discovery reads the process environment only** — a route naming no credential defers to the catalog provider's own resolution, which interrogates environment variables (`AZURE_OPENAI_API_KEY`, `AWS_PROFILE`, `AWS_ACCESS_KEY_ID`, and each provider's own set). It reads no local credential directory, so `~/.aws/credentials` without an exported `AWS_PROFILE` resolves as unconfigured, and a value held by the harness credential seam is invisible to it unless the process environment carries it too.
- **Settings can add or override routes, not remove composition routes** — the user layer merges over the composition `base`, so deleting a `cordis.yml`-provided provider is a composition change; `replace` on the namespace only resets the user layer.
- **The layered merge has no delete for dict keys** — the settings seam merges the composition `base` and the user layer per key, recursively, so a `reasoningEfforts` level, `modelOverrides` entry, or `compat` field the base declares cannot be removed by the user layer, only overridden — and for `reasoningEfforts` absence *is* the meaning ("not offered"), so a base-declared level stays offered. This only triggers when a `cordis.yml` entry config declares per-model reasoning fields for the same model the user layer edits; the supported posture is to leave those to the settings document (the shipped composition mounts the adapter dormant), and a `models` list is an array replacing wholesale, which is the in-band escape.
- **`headers` can carry a credential the redactor never sees** — the profile's `headers` dict is plain strings, so `Authorization` or `api-key` set there is returned verbatim by a redacted `describe()` and rendered by any configuration UI. Store credentials as `apiKeyEnv` references; making the dict write-only is deferred with the rest of the [wire-boundary work](../llm/README.md#known-limitations-and-deferred-work).
- **A route's catalog never refreshes itself** — the catalog is whatever `settings.yaml` says, so a model list is only as current as its last edit. Nothing here queries a provider for the models it serves; a route gains a model when someone writes one.
- **One wire protocol per route** — `api` applies to the whole route, so a mixed-protocol catalog route (an OpenAI-style catalog spanning Responses and Chat Completions) cannot host a model of the other protocol, and adding a model such a route does not describe requires naming `api` and moving every model onto it. Splitting the provider across two route keys is the workaround.
- **A modality declaration is not verified, and over-claiming outlives the turn** — nothing interrogates an endpoint for what it accepts, so a model declaring `image` its gateway does not serve is refused by the provider mid-turn rather than here. Prompt admission commits the user message durably before the request is built, so the rejected image stays in the session log: that model keeps re-sending it, and model selection refuses a switch to any text-only model. Recovery is another image-capable model, a fork before the image, or a new session; rolling an unconsumed image message back out of the log on a failed send is deferred.
- **Video is sent on `openai-completions` only, in the part a llama.cpp server reads** — the `input_video` part was measured against a llama.cpp server and no other endpoint. The declaration is not verified, the same as an image's: an OpenAI-compatible endpoint that does not read the part answers with its own error or ignores it. Sending video on another protocol needs that protocol's own body rewrite.
- **A video is sent whole and inline** — the adapter does not trim, transcode, or upload it. The file is held in memory as bytes and again as base64 while the body is built, so `videoInputMaxBytes` is also what bounds that memory, and it may be at most 256 MiB, past which the encoded file does not fit in one request body. Producing a clip small enough is the caller's work.
- **The output cap of a video request is computed without the video** — pi-ai lowers the cap to what its estimate leaves of the model's `contextWindow`, less a 4,096-token reserve, and it estimates from its own Context, which holds the message's text and not its video. A request whose video tokens plus that cap exceed the context window therefore leaves with a cap that does not fit; what the server does then was not measured. `videoInputMaxBytes` and the caller's own `maxTokens` are the two controls: at the measured rate above, 375 KB of 360p video is about 22,000 tokens.
- **The video's message is rewritten whole** — the hook replaces the content pi-ai built for that message, so anything pi-ai attached to it is lost. Today that is the Anthropic-style cache marker, which pi-ai puts on the last message of a request in two cases only. One is a model whose installed catalog entry asks for that cache format; in the installed catalog those are entries of the `openrouter` route only, all of them Anthropic models. The other is any model of a route named `openrouter` whose id starts with `anthropic/`, declared by hand or not, because pi-ai reads those two names. A profile cannot ask for the format, so no other route gets the marker.
- **A `video` block outside a `video-watch` request is left out without notice** — the request goes out without it and nothing reports that a block was skipped, the same as for a `file` block. No producer writes a `video` block into a message of a conversation: `watch_video` of [`@neo/tool-fs`](../../fs/tool-fs) sends its clip in a `video-watch` request and returns text. So today only content that enters through an entry that does not filter block types reaches this.
- **The purpose is the caller's word** — the adapter sends a video because the request says `video-watch`. It cannot verify that the request was built outside the conversation, so code that calls `ctx.llm` with that purpose and an attachment reference has that file sent to the route's endpoint. A content block cannot do this, because the purpose is a field of the request and not of its content.
- **A video file that cannot be read fails without the store's code** — the request ends before any provider I/O with the store's message and the code `UNKNOWN`, since the seam keeps the code of a `HarnessError` only. A caller that needs to tell a corrupt file from a missing one has to read the message, or read the file itself first.
- **An unauthenticated route depends on its protocol** — naming no credential resolves the route as configured-but-keyless, but pi-ai's OpenAI-compatible implementation still requires an API key or an `Authorization` header, so a keyless local server needs a placeholder credential referenced by `apiKeyEnv` or an `Authorization` entry in `headers`.
- **`GenerateOptions.stop` is unsupported** — pi-ai's common stream options cannot guarantee stop-sequence behavior across providers, so the adapter rejects the field.
- **In-history `system` messages use pi-ai's common context conversion** — provider-specific placement follows pi-ai rather than a harness-owned wire override.
- **Provider HTTP status is unavailable** — pi-ai error events do not expose a stable HTTP status across providers; failures expose only stable harness error codes.
- **Invalid tool arguments are detected from streamed text only** — the installed pi-ai does not report the completed argument text or a parse failure, so the adapter judges the concatenated `toolcall_delta` text. Arguments pi-ai takes from outside the stream are forwarded as pi-ai parsed them: a Responses server that completes a call without streaming its arguments, or whose final arguments differ from the streamed text, is not checked, and an incomplete streamed prefix whose truncating parse equals valid final arguments fails the attempt. Text the truncating parse would read without losing a field, such as a trailing comma or content after the closing brace, also fails the attempt, because the check cannot tell it from a dropped second object. Replacing this check with the per-call `argumentsError` of pi-ai 1.3 is deferred with that upgrade.
- **Retry policy is provider-owned, not an SDK retry** — each provider profile may configure nested `retryPolicy`, which `@neo/llm-retry` executes at the agent failed-step extension point; pi-ai SDK retries stay disabled so durable agent steps and `llm/retry` events own every visible attempt, and direct `ctx.llm.stream()` calls remain single-attempt.
