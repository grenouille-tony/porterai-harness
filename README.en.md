<p align="center">
  <img src="docs/assets/logo.svg" alt="PorterAI Harness" width="320" />
</p>

<p align="center">
  A local-first, auditable, extensible AI agent harness.<br/>
  <sub>Windows-first · zero runtime dependencies · MIT</sub>
</p>

<p align="center">
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D20.11-3c873a?style=flat-square" />
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%2F11-0078d4?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
  <img alt="Runtime deps" src="https://img.shields.io/badge/runtime%20deps-0-success?style=flat-square" />
</p>

---

PorterAI Harness turns model output into **auditable actions**: read/write files, run commands,
call MCP tools, spawn subagents, and keep working across turns.

It is a local-first runtime that ships the infrastructure an agent actually needs: an event log,
tool boundaries, context compression, extension seams, CLI/Web surfaces and long-running modes.
The engineering layer includes strict TypeScript, 74 automated tests, CI, a Windows installer,
an approval UI, structured logs, session locks, crash recovery, and hard safety boundaries.

## Why another agent?

| | Typical | PorterAI Harness |
|---|---|---|
| **Truth** | In-memory message array | Append-only event log; history is a projection |
| **Safety** | "Please don't delete files" | Path sandbox (incl. Windows junctions), command rules, **fail-closed** approvals |
| **Extensibility** | Edit the loop | Tools, policies, prompts, skills and MCP are registrations |

## 30-second offline demo

```bash
npm install -g porterai-harness
porterai demo
```

Six scenarios (tour, security, multi-agent, crash recovery, MCP, long-running) run in a temp
directory and clean up after themselves. No API key required.

## Install

### Windows (recommended)

No admin rights. The default target is `%LOCALAPPDATA%\PorterAI`, but you can choose any writable directory with `-Prefix` (for example, drive D):

```powershell
# Custom directory (recommended if C: is small)
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Prefix "D:\Tools\PorterAI"

# Default directory
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

The script checks Node, installs into the chosen directory, adds it to the **user** PATH, and verifies the CLI.
`install.cmd` is a batch wrapper (not an `.exe`); double-clicking uses the default C: path—use the command above for D:.

Other flags: `-InstallNode` (winget LTS), `-NoPath` (call the shim directly), `-Force` (upgrade/reinstall).
Uninstall with the same prefix: `.\scripts\uninstall.ps1 -Prefix "D:\Tools\PorterAI"`.

> There is **no `.exe` installer** yet. Windows uses the PowerShell installer, npm, or a source build.
> A GUI installer with a folder picker can be added later with Inno Setup / WiX (see the [FAQ](docs/faq.md#有-exe-安装包吗)).

### npm (all platforms)

```bash
npm install -g porterai-harness
porterai --version
```

> Not published yet? Use the Windows installer, build from source, or
> `npm install -g github:grenouille-tony/porterai-harness`.

Requires **Node.js ≥ 20.11** (22 LTS recommended).

### From source

```bash
git clone https://github.com/grenouille-tony/porterai-harness.git
cd porterai-harness
npm ci && npm run build && npm test
node dist/cli/main.js --version
```

## Quick start

```powershell
cd D:\my-project
porterai init
$env:DEEPSEEK_API_KEY="sk-..."
porterai doctor
porterai run "Read the README and list the three most important files."
porterai serve            # http://127.0.0.1:5678
```

`porterai init` creates `porterai.config.json`, `PORTERAI.md` (auto-loaded project instructions),
`.env.example`, an example skill, and a git-ignored `.porterai/` state directory.

## Features

- **Agent loop** — steps, bounded parallel tool groups, streaming tokens, usage accounting.
- **Event log** — every turn/step/tool/compaction/approval event is appended to `session.v1.jsonl`;
  messages are projected from a *surface*, so compaction shadows instead of deleting.
- **Crash recovery** — torn tails are ignored; calls without results are repaired as "outcome unknown".
- **Tool pipeline** — JSON Schema validation → sandbox/command/secret policies → approval →
  timeout/cancel → post-processing (spill) → structured result.
- **Safety** — `read-only` / `workspace-write` / `danger-full-access`; `.git` and `.porterai`
  write-protected; approvals fail closed; secrets redacted; SSRF guard in `web_fetch`.
- **Extensions** — local `.mjs` plugins (tools/policies/prompts/skills), `SKILL.md` discovery,
  stdio MCP client with tool bridging.
- **Multi-agent** — spawn/fork subagents with isolated sessions, background jobs with completion
  notices, workflow fan-out.
- **Long-running** — persisted goals, RRULE-subset scheduler with catch-up, cross-session memory
  index, single-instance daemon.
- **Surfaces** — CLI (19 commands), zero-build Web UI (SSE, tool cards, approvals, dark/light/system theme, runtime settings), HTTP API.

## Architecture

```text
Entry
  CLI  ·  Web UI (HTTP + SSE)  ·  Daemon (schedule / goals)
        │
        ▼
Composition root
  PorterAI (src/app.ts)
  config → registry → plugins / skills / MCP → memory
        │
        ▼
Session
  SessionRuntime (src/runtime.ts)
  adapter · tool registry · pipeline · prompt · observations · plan
        │
        ▼
Loop
  runTurn (src/core/loop.ts)
  step → notices → context → compact → model → tools
        │
        ├──────────────────┬────────────────────┐
        ▼                  ▼                    ▼
  SessionLog          LLM adapter          ToolPipeline
  events + surface    streaming / retry     validation / sandbox / approval
        │                                    │
        ▼                                    ▼
  Projection                            built-in tools / MCP
  UI / CLI view                         plugins / skills / subagents
```

Read [docs/architecture.md](docs/architecture.md) for the long version.

## CLI

```text
porterai [run] <task>          one-shot turn
porterai chat                  interactive REPL
porterai resume <id>           resume + repair
porterai serve                 Web UI (HTTP + SSE)
porterai sessions|replay|inspect|project
porterai prompt|capabilities|config|doctor
porterai init|demo
porterai goal|schedule|memory|daemon
porterai auth|version|help
```

Full reference: [docs/cli.md](docs/cli.md).

## Configuration

Precedence: defaults < `~/.porterai/config.json` < `<project>/porterai.config.json` < env < flags.

```json
{
  "provider": "deepseek",
  "model": "deepseek-chat",
  "sandbox": "workspace-write",
  "approval": "auto",
  "compaction": { "enabled": true, "maxContextTokens": 60000, "keepTail": 8 },
  "multiAgent": { "enabled": true, "maxConcurrent": 4, "maxDepth": 2 },
  "skillsDirs": ["skills"],
  "mcpServers": []
}
```

Any OpenAI-compatible endpoint works (DeepSeek, OpenAI, OpenRouter, Ollama, vLLM, LM Studio).
See [docs/configuration.md](docs/configuration.md).

## Safety model

- The sandbox resolves real paths (`realpathSync.native` on Windows) and blocks symlink/junction escapes.
- Dangerous commands are denied; sensitive ones require approval; **no approver means deny**.
- API keys prefer environment variables or `~/.porterai/credentials.json` (0600), never the repo.
- Web binds to `127.0.0.1` by default; non-loopback requires a token.
- Plugins and MCP servers are trusted code with your user's permissions — review before loading.

Details: [docs/security.md](docs/security.md).

## Tests

```bash
npm run typecheck
npm test          # 74 tests, ~2s
node scripts/smoke.mjs
```

CI runs Windows + Ubuntu × Node 20/22, plus a Windows installer smoke test.

## Docs

[Getting started](docs/getting-started.md) · [Architecture](docs/architecture.md) ·
[CLI](docs/cli.md) · [Configuration](docs/configuration.md) · [Tools](docs/tools.md) ·
[Security](docs/security.md) · [Extensions](docs/extensions.md) ·
[Multi-agent](docs/multi-agent.md) · [Long-running](docs/long-running.md) ·
[Web/API](docs/http-api.md) · [Design decisions](docs/design-decisions.md) · [FAQ](docs/faq.md)

## License

MIT. See [LICENSE](LICENSE).

> PorterAI is an in-process agent, not an OS-level sandbox. Plugins and MCP servers run with your
> permissions. Do not load untrusted code or run untrusted tasks with `sandbox=danger-full-access`.
