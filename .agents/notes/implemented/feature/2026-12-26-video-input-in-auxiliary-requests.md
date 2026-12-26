# Agent Note: A model request can carry one video, outside the conversation

Status: implemented

## Problem

[`read_video`](2026-12-23-read-video-samples-frames.md) shows a model a video as sampled frames. Its note left the server's own video input open as a later addition for long videos: a llama.cpp server reads a video content part and samples the file itself, at about 74 tokens a second of 360p video against about 150 for one small frame a second. Nothing in the harness could send that part. `@neo/llm` had no block for a video, `@neo/llm-pi-ai` had no modality to declare one with, and pi-ai's Context, which the adapter builds every request through, has text and image content only.

That note also said why a video does not belong in a conversation. The whole file would be sent again with every later request that still holds it, and the session log, compaction and the token meter would each need to handle a block they do not know. The planned `watch_video` tool avoids both: it trims a clip, saves it as an attachment, and asks about it in a request of its own, outside the conversation, and only the answer returns to the conversation, as text. This change is the part of that feature below the tool: the vocabulary, the modality and the serialization. The tool is a separate change, and until it lands nothing builds a video block.

## Decision

**A `video` block that travels only in auxiliary requests.** `VideoBlock` in `@neo/llm` holds a `FileAttachmentRef`. `ModelModalityMap` gains `video`, `GenerateOptions.purpose` gains `video-watch`, and `contentHasVideo` sits beside `contentHasImage` over one shared walk of nested tool-result content.

`ContentBlockMap` asks that a new core block land with adapter, UI and compaction support. This block lands with the first and without the other two, on purpose. Its JSDoc says that it travels only in an auxiliary request, as the single video of the last user message, and that no producer writes one into a session event. The conversation UI and compaction act on session events, so there is nothing for them to handle. `FileBlock` is the precedent in the other direction: it reaches the UI and no model, and says so in its JSDoc. The sentence on `ContentBlockMap` now names both blocks and asks that a block which cannot reach one of the three state that limit in its own JSDoc. What keeps the exception safe is that the adapter never drops a video. Every position it cannot send is an `UNSUPPORTED_CONTENT` rejection, the policy [the note that once removed the image block](../simplification/2026-07-04-drop-image-content-block.md) named for a block that arrives ahead of full support.

**The modality is declared like an image and kept out of pi-ai's descriptor.** `video` is accepted in a model's `input` and in a route's `defaultInput`, and resolves through the same chain as [the other modalities](../architecture/2026-08-12-pi-ai-route-default-input-modalities.md). pi-ai types `Model.input` as `text | image`, so resolution splits `video` off into a table beside the models, `RouteCatalog.videoMaxBytes`, the way `configuredMaxTokens` is kept. `listModels` and `resolveModel` add it to `inputModalities`. The compile-time gate over pi-ai's modality union still covers pi-ai's own two, so a pi-ai upgrade that adds `video` fails compilation there and is resolved by a person.

**Two declarations fail when the profile is resolved.** `video` on a model whose resolved `api` is not `openai-completions` fails, and `video` on a route without `videoInputMaxBytes` fails. Both messages name the route and the model. Both are raised in `resolveRouteModels`, which the settings validator runs, so the declaration is refused where it is written. The check reads each model's resolved protocol and modality list, so a `video` that reaches a model through `defaultInput` or `modelOverrides` is refused the same way. It is not skipped: a model that reports `video` and has every video refused would be a capability nothing can use.

**`videoInputMaxBytes` is a route field with no default.** It is the largest video file, in bytes, the route sends in one request. What a request body may weigh depends on the endpoint and on any proxy in front of it, and nothing here can interrogate either, so a library constant would answer for a deployment it cannot see. The table maps each video-declaring model to the route's limit, so one lookup answers both questions a request asks: no entry means the model did not declare video, and the value is the limit.

**The limit is accepted on a route where no model declares `video`.** It has no effect there. The settings layers merge per key and have no delete, so a deployment whose composition sets the limit, and whose user layer then stops declaring `video`, could not remove the key. Refusing the pair would leave that deployment with a section it cannot write.

**One position is accepted, and it is checked before any I/O.** `findVideoRequest` accepts a top-level `video` block of the last user message, the only video of the request, in a message whose other blocks are all text and hold some text. Each part of the rule follows from how the video is sent:

- The adapter rewrites the last `role: "user"` message of the request body, so the video's message has to be that one. A video in any other message, or nested in a tool result, is refused.
- The rewrite replaces that message's content, and pi-ai turns the images of a tool result into a further user message. An image or a tool result beside the video would be lost or would move the target, so the other blocks must be text.
- The adapter sends an in-history `system` message with the user role, so one that follows the video's message would become the last user message of the body. It is refused.
- A video with no text is refused. The request is a question about a clip, and a message that pi-ai would build with empty text is not a case to guess at.

Then `stream` checks the model's protocol, whether the model declared `video`, that an attachment service is mounted, and the file's size against the limit. The size check reads the attachment reference; the attachment service verifies the stored bytes against it on every read. Only then is the file read, with the caller's cancellation signal.

**The video is written into the body pi-ai built.** The message's text goes through pi-ai as usual. The adapter passes pi-ai an `onPayload` hook only when the request carries a video and passed every check, so every other request is built exactly as before. The hook is `withVideoParts` in `src/video-payload.ts`, a pure function over an `unknown` body. It replaces the content of the last user message with the message's parts in block order, text as `text` and the file as one base64 `input_video`, and returns a new body. Block order is kept because the measurements made before this change found the input-token count the same for every order, and the runs that checked answer quality used text, video, text; the caller chooses.

**A body the video cannot be written into stops the request.** From inside the hook, returning `undefined` makes pi-ai send the body as built, which holds the question without the video; the model would answer about a clip it never received. A throw is the only result that stops pi-ai before it sends. pi-ai reports a hook's throw as an error event that keeps the message and loses the code, so the adapter keeps the `LlmError` the hook threw and raises it from its own generator. The request ends in `UNSUPPORTED_CONTENT` and nothing was sent. An error of any other class takes pi-ai's path and stops the request the same way.

**`context.ts` names the block.** The user-content switch has a `video` case with a comment in place of the default arm, which is for blocks that are dropped. The text of the video's message is the only part of it that crosses pi-ai's Context.

## Alternatives considered

- **A video block that a conversation can hold.** That is the full version of the `ContentBlockMap` rule: session events, UI, compaction and the token meter. It was set aside for the reasons the `read_video` note gives. The file would be sent again on every later request, and a conversation has no way yet to say what a video costs or when to let go of it.
- **No core block: a field on `GenerateOptions`.** It would leave `ContentBlockMap` alone. Where the video sits among the text is part of the request, and content is where every reader of a request looks, including the listeners that log auxiliary calls. A side field would be a second place for content.
- **Putting `video` into pi-ai's `Model.input` with a cast.** The value would travel into pi-ai code that knows two modalities, and the gate that catches an upstream change to that union would have to be weakened to allow it.
- **Sending video requests with a direct `fetch`, around pi-ai.** The adapter would then own a second copy of authentication, headers, attribution, reasoning dispatch, stream parsing, error classification and the idle watchdog, for one content part.
- **A default for `videoInputMaxBytes`.** Any number is a guess about someone else's endpoint. Requiring the field makes the person who declares `video` state it once.
- **Refusing `videoInputMaxBytes` without a video model.** Stricter, and it strands the layered deployment described above.
- **Skipping models of another protocol on a mixed route.** The route-level reasoning switches do that, because they are a default for the models that can take them. A modality is a statement about each model it lands on, so one that cannot be honored is refused where it is written.
- **Returning the body unchanged when it has no user message.** That sends the question without the video.
- **Letting pi-ai report the hook's throw.** The request would still stop, with the code `PI_AI_ERROR`, which says nothing about the cause.
- **Enforcing "auxiliary only" in the adapter.** The mark the agent loop puts on its requests is the identity of the request object, and `LlmRuntime` may hand the adapter a copy. Reading `purpose` would turn a field that classifies a call into a permission any caller grants itself. The adapter checks the position, which is what it can verify.
- **Checking the byte count again after the read.** The attachment service already refuses a stored file whose length differs from its reference.
- **Requiring `text` wherever `video` is declared.** The modality lists do not require it beside `image` either, and the request rule already requires text beside the video.

## Consequences

- A tool can ask a video-capable model about one clip: `createUserMessage` with text and one `video` block, on a model whose `inputModalities` name `video`, with `purpose: 'video-watch'`.
- Until `watch_video` lands, the block has no producer and `video-watch` has no reader. Both are the vocabulary that change needs from this one.
- A conversation that held a video would have its first request sent and every later one refused, because the video would no longer sit in the last user message. No producer writes one; admission of user content does not check for it.
- The output cap of a video request is computed without the video. pi-ai lowers the cap to what its estimate leaves of the context window, and the estimate reads its own Context. A test pins the cap of one request with and without the video to the same value. The caller's `maxTokens` and the route's `videoInputMaxBytes` are the two controls.
- The file is held in memory as bytes and again as base64 while the body is built, so the limit also bounds that memory.
- The hook replaces the content pi-ai built for the video's message. The Anthropic-style cache marker pi-ai puts on the last message, on a model whose catalog entry asks for that cache format, is not carried over.
- A declared `video` is not verified against the endpoint, the same as a declared `image`.
- `@neo/llm-replay` still refuses `video` in a replay model's `inputModalities`. A keyless test of `watch_video` that needs a replay model to declare it has to widen that check.
- Logging the auxiliary request, so that what the model was shown can be reconstructed, belongs to the tool that builds it, as it does for compaction and session titles.
- `packages/extensions/tool-cordis/src/api-catalog.ts` is regenerated for the new declarations.

## Not verified

- No request was made to a real server in this change. The body shape is the one measured beforehand with the reference model on a llama.cpp server: the `input_video` part with the whole file in base64, accepted in a streamed request, with a 40-second 360p clip costing 3,117 input tokens in every order of text and video and a 300-second one of 375 KB costing 22,357. The tests here read the body a local mock server receives.
- What the auxiliary request does to the cached prefix of the waiting conversation, on a server with one slot.
- What the server does when the video's tokens plus the output cap exceed the context window.
- Whether any endpoint other than a llama.cpp server reads the `input_video` part.
- Time and memory for a file at a large limit, and the body-size limits of proxies in front of an endpoint.
- The cache-marker case above was read in pi-ai's source and not exercised.
