# NEO

> _"Free your mind."_

[![CI](https://github.com/skyvanguard/NEO/actions/workflows/ci.yml/badge.svg)](https://github.com/skyvanguard/NEO/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**NEO** is a local-first AI agent harness built for offensive security. Everything is a plugin; the runtime is powered by [Cordis](https://github.com/cordiverse/cordis). A local model does the reasoning, a local toolkit does the work, and **nothing leaves the box**.

It's a hardened fork of [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness), wired end to end for real engagements — reconnaissance, enumeration, exploitation, and post-exploitation — with the agent reasoning locally and its tools running in a controlled sandbox.

---

## Why NEO

- **Local-first, zero cloud.** Points at a local, OpenAI-compatible model (e.g. a `llama.cpp` server). No external API, no telemetry, nothing leaving the host — the OPSEC posture offensive work needs.
- **Everything is a plugin.** Models, tools, skills, search and providers all compose through Cordis. Add or swap capabilities without forking the core.
- **Sees, watches and listens.** The agent reads screenshots, diagrams and images directly, samples frames from video, and transcribes recordings with a local speech recognizer — CTF artifacts, hardware/token photos, screen captures, call audio. Video needs `ffmpeg` on the host; audio stays off until a recognizer model is configured.
- **Full offensive toolkit.** Drives the toolset installed on the host (nmap, ffuf/gobuster, sqlmap, netexec/impacket, john/hashcat, Metasploit, …) from a sandboxed shell, with long scans running as background jobs. The `pentest` agent preset retunes the agent for authorized engagements and CTF work: reconnaissance before exploitation, and evidence for every finding.
- **Code Mode.** Instead of one tool call per step, the model writes a short TypeScript program that chains several tool calls in a single step.
- **Web research that stays yours.** Search runs through a self-hosted SearXNG — no queries leave under your identity. Pages are read part by part, PDFs included; an isolated Chromium for JavaScript-heavy pages ships switched off.
- **Subagent orchestration.** Delegates parallel work to subagents and workflows; the orchestrator reasons while workers fan out — optionally onto a smaller, dedicated model.
- **Skills and MCP.** Reusable playbooks dropped under `~/.neo/skills` are picked up without a restart and loaded on demand. External [MCP](https://modelcontextprotocol.io/) servers plug in as native tools.
- **Long sessions.** Sessions are stored on disk, and a long one is compacted so it keeps working past the context window.
- **Web cockpit.** A browser UI to drive the agent, served on loopback and reached over an SSH tunnel. It follows the browser's language — Spanish, English or Chinese — and falls back to Spanish. Files the agent produces arrive as downloads in the chat.

---

## Architecture

```
   Browser (via SSH tunnel)
            │
            ▼
      NEO Web UI  ──►  Agent runtime (Cordis plugin tree)
                            │
        ┌───────────────────┼────────────────────────┐
        ▼                   ▼                         ▼
  Local LLM + vision   Sandboxed tools          Skills · Search
  OpenAI-compatible    shell · fs · web · MCP   (SearXNG · catalog)
```

- **Model** — any local OpenAI-compatible endpoint. Reference setup: a dense reasoning model on `llama.cpp` with speculative decoding and a vision projector.
- **Runtime** — the Cordis plugin tree: session state, tool registry, the approval/sandbox stack, and the model route.
- **Agent presets** — an agent is a list of plugins. Five ship under [apps/cli/config/agent-presets](apps/cli/config/agent-presets): `standard`, `code` (Code Mode), `pentest`, `minimal`, and `cordis` for authoring new ones.
- **Access** — loopback-only by design; the UI is reached through an SSH tunnel.

---

## Quick start

Requirements: Node `^22.19 || >=24` and [pnpm](https://pnpm.io). From a repository checkout:

```sh
pnpm install
pnpm run build
pnpm neo web
```

The Web UI serves at `http://127.0.0.1:3080` (loopback only). Reach it from another machine over an SSH tunnel:

```sh
ssh -N -L 3080:127.0.0.1:3080 <user>@<host>
# then open http://127.0.0.1:3080
```

Point NEO at your model from **Ajustes → Modelos** (Settings → Models) — any OpenAI-compatible base URL and model id.

---

## Security model

NEO's agent **executes code and commands** on the host. It binds to **loopback** and refuses `--host 0.0.0.0` — reach it through an SSH tunnel, never a raw port on an untrusted LAN. The Web UI ships **no authentication of its own**: treat access to the loopback port as full control of the machine. Run it only on infrastructure you control.

Shell commands run under the session's sandbox policy, enforced with bubblewrap or Landlock on Linux, Seatbelt on macOS, and a restricted token on Windows. When no sandbox is usable, a confined command fails instead of running unconfined.

---

## Responsible use

NEO is for **authorized** security work only — engagements you have explicit written permission to perform, CTFs, research, and your own systems. Using it to access or attack systems without authorization is illegal and against its intent. You are responsible for staying within the scope and the law of your jurisdiction.

---

## Development

- [AGENTS.md](AGENTS.md) — agent and codebase conventions.
- [CONTRIBUTING.md](CONTRIBUTING.md) — build, test, and contribution workflow.
- [docs/](docs) — architecture maps: the [agent lifecycle](docs/agent-lifecycle.md), the [capability seams](docs/capability-seams.md), and the [tool execution pipeline](docs/tool-execution-pipeline.md).
- [.agents/notes/](.agents/notes/README.md) — decision records: what was decided, what it beat, and what it cost.
- [python/](python/README.md) and [examples/](examples/README.md) — the Python SDK, which drives NEO as a subprocess over JSON-RPC, and sample agents.

Every pull request and every push to `master` runs one CI job: build, `hygiene`, typecheck, lint, and the test suite under a per-file 100% coverage gate.

## License

[MIT](LICENSE). Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
