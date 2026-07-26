# Dust Gateway - OpenAI-Compatible Proxy for Dust.tt via dust-cli

A local OpenAI-compatible HTTP proxy that bridges [Dust.tt](https://dust.tt) AI agents into any OpenAI-compatible client (like OpenCode), plus a Windows system-tray companion app for managing auth and the gateway process.

## What it does

The gateway wraps the official [`@dust-tt/dust-cli`](https://github.com/dust-tt/dust) authentication flow (MIT-licensed) and talks to Dust's own web/human-auth API - the same endpoints the dust.tt website itself uses. It exposes standard OpenAI endpoints (`/v1/chat/completions`, `/v1/models`, `/health`), translates chat requests into Dust conversation calls, polls for the agent's answer, and streams the result back in OpenAI SSE/JSON format.

**Tool calling:** Dust's web API has no native function-calling protocol, so the gateway emulates one - it describes available tools to Dust inside the prompt using a strict envelope format, and Dust's plain-text reply is parsed back into OpenAI-style `tool_calls`. This is what lets an agentic client like OpenCode use its own tools (read, edit, bash, etc.) through a Dust-backed model.

**DustGatewayTray** (Windows, C#/WPF, .NET 10): a system-tray companion that shows Dust auth status and gateway health, lets you trigger `dust login`/`dust logout`, and start/stop/restart the Node.js gateway process - all without a terminal window.

## Features

- OpenAI-compatible endpoints: `/v1/chat/completions` (streaming + non-streaming), `/v1/models`, `/health`
- 9 preconfigured Dust agents (default, help, GPT-5.5, GPT-5.5 Thinking, GPT-5 Mini, Claude Haiku, Claude Sonnet, Gemini Pro, Mistral) - edit `models.json` to add/remove
- Emulated OpenAI-style tool/function calling on top of Dust's web API
- Conversation continuity via a local thread-hash-to-conversation-id cache (`state.json`, capped at 200 threads)
- Secure token storage via OS credential manager (`keytar` / Windows Credential Manager) - no plaintext tokens on disk
- Windows watchdog script for auto-restart on crash, plus optional Scheduled Task autostart
- System-tray GUI (Windows) for auth/process management without a terminal

## Quick Start

### Prerequisites

- Node.js 18+
- .NET 10 SDK (only needed if you want to build the DustGatewayTray app)
- A Dust.tt account with access to the agents you want to use

### Setup

```bash
git clone https://github.com/susmnavorasem/Dust-Gateway.git
cd Dust-Gateway
npm install
```

### Authenticate

The gateway uses the official `dust-cli` login flow (interactive workspace selection, opens a browser):

```bash
npx dust login
```

Tokens are stored via `keytar` in your OS credential store - never written to a plaintext file.

### Start the Gateway

```powershell
.\start-dust-cli-gateway.ps1
```

Or directly:

```bash
node server.mjs
```

Success: listens on `http://127.0.0.1:8792/v1`.

> **Port note:** 8792 is also used by some other local gateway setups (e.g. Fireworks Rotator in some configurations). Check nothing else is already bound to 8792 before starting, or override with the `DUST_GATEWAY_PORT` environment variable.

### Verify

```bash
curl http://127.0.0.1:8792/health
```

### Auto-restart watchdog (Windows)

```powershell
.\watchdog.ps1
```

Or install as a Scheduled Task using `task.xml` as a template (edit the placeholder path inside it first, then import via Task Scheduler).

## Configuration

| Environment variable | Default | Description |
|---|---|---|
| `DUST_GATEWAY_HOST` | `127.0.0.1` | Bind host |
| `DUST_GATEWAY_PORT` | `8792` | Listen port |
| `DUST_GATEWAY_WORKDIR` | current directory | Working directory context |
| `DUST_GATEWAY_MAX_THREADS` | `200` | Max cached conversation threads in `state.json` |
| `DUST_GATEWAY_ANSWER_TIMEOUT_MS` | `300000` | Max wait time for a Dust agent reply |
| `DUST_GATEWAY_POLL_INTERVAL_MS` | `1200` | Polling interval while waiting for an answer |
| `DUST_GATEWAY_REGION_URL` | `https://dust.tt` | Dust API region base URL |
| `DUST_GATEWAY_WORKSPACE_ID` | (from keytar) | Override the Dust workspace to use |

Model list: `models.json` maps a local `id` to a Dust `agentSid` - edit this file to add or remove agents available to clients.

## Security

- **No plaintext secrets.** Auth tokens are stored exclusively via `keytar` (OS credential manager - Windows Credential Manager). There is no on-disk token cache.
- **`state.json` is excluded from version control** - it accumulates real conversation-thread metadata over time and is user-specific runtime data, not source.
- The gateway binds to `127.0.0.1` by default.

## License

Source code: [CC BY-NC 4.0](LICENSE) - free for non-commercial use. Commercial use requires a separate license - see [COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md).

This project wraps the official [`@dust-tt/dust-cli`](https://www.npmjs.com/package/@dust-tt/dust-cli) (MIT license, by Dust) - see their repository for the underlying CLI and its own license terms.

Copyright (c) 2026 susmnavorasem.

---

**Keywords:** Dust Gateway, Dust.tt proxy, dust-cli wrapper, OpenAI-compatible proxy, Dust AI agent bridge, tool calling emulation, keytar secure token storage, Windows system tray gateway manager
