<div align="center">
  <img src="docs/assets/logo.svg" alt="PorterAI Harness" width="300" />
  <h1>PorterAI Harness</h1>
  <p>A self-hosted, event-sourced, extensible AI coding agent harness</p>

  <p>
    <a href="https://github.com/grenouille-tony/porterai-harness/actions/workflows/ci.yml">
      <img alt="CI" src="https://img.shields.io/github/actions/workflow/status/grenouille-tony/porterai-harness/ci.yml?branch=main&style=flat-square" />
    </a>
    <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D20.11-3c873a?style=flat-square" />
    <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-4b5563?style=flat-square" />
    <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
    <img alt="Runtime dependencies" src="https://img.shields.io/badge/runtime%20deps-0-success?style=flat-square" />
  </p>

  <p>
    <a href="#quick-start">Quick Start</a> ·
    <a href="#features">Features</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#development">Development</a> ·
    <a href="docs/README.md">Docs</a> ·
    <a href="README.md">中文</a>
  </p>
</div>

---

## Overview

PorterAI Harness is a self-hosted AI coding agent harness. It runs in your workspace or on your
server and turns model output into auditable actions: read and write files, run commands, call
MCP tools, delegate work to subagents, and continue working across turns.

The harness includes the infrastructure behind those actions: an append-only event log, a
tool execution pipeline, sandbox and approval policies, context compaction, plugins, skills and
MCP, CLI/Web interfaces, background jobs, goals, schedules and memory. It has no runtime
third-party dependencies and requires Node.js 20.11 or newer.

```text
model output → structured tool call → policy and approval → tool execution → event log → projection
```

## Features

- **Event-sourced sessions** — turns, steps, tool calls, approvals and compaction are appended to
  `session.v1.jsonl`; message history is projected from the event log and can be replayed,
  inspected or repaired.
- **Guarded tool execution** — JSON Schema validation → sandbox, command and secret policies →
  approval → timeout/cancellation → output spill → structured tool result.
- **File and command tools** — read, write, precise edits, multi-file patches, search, image
  reading, foreground commands and background jobs.
- **Web access** — `web_search` supports DeepSeek Search API and Tavily with deduplication,
  caching, retries and source cards; `web_fetch` applies SSRF checks and validates redirects hop by hop.
- **Context management** — compaction is sized to the model context window and prunes large tool
  results first. Runtime context, time samples and project instructions are injected separately
  to keep the prompt prefix stable.
- **Extensions** — local plugins, `SKILL.md` skills, stdio MCP servers, and custom tools, policies
  and prompt sections.
- **Multi-agent and long-running work** — subagents, workflows, background jobs, goals, schedules,
  memory indexing and a daemon.
- **Observability** — the Web UI provides chat and trajectory views, request snapshots, tool cards,
  search sources, file previews and token usage; the CLI provides `inspect`, `replay` and `project`.
- **Engineering foundation** — strict TypeScript, unit and integration tests, CI, documentation
  link checks, installer scripts and a `doctor` command.

## Quick Start

Requirements:

- Node.js `>= 20.11`
- Windows, macOS or Linux

From the repository root:

```bash
npm start
```

The first run installs dependencies, builds the project and starts the Web UI at
<http://127.0.0.1:5678>. Later runs use the same command.

Open **Runtime settings** in the page to configure:

- API key
- Workspace
- Provider, model and endpoint
- Sandbox and approval mode

Saving applies the settings immediately and reloads the page. You can also configure credentials
through the environment, for example `DEEPSEEK_API_KEY` in `<workspace>/.env`, or with:

```bash
porterai auth set
```

For a no-key introduction, run the offline demo:

```bash
node dist/cli/main.js demo
```

The demo covers file tools, sandbox/approval behavior, multi-agent work, crash recovery, MCP and
long-running scenarios.

## Configuration

Configuration is merged in this order (lowest to highest priority):

```text
defaults < ~/.porterai/config.json < <workspace>/porterai.config.json < environment variables < CLI flags
```

Minimal example:

```json
{
  "provider": "deepseek",
  "model": "deepseek-chat",
  "sandbox": "workspace-write",
  "approval": "auto"
}
```

OpenAI-compatible endpoints and independent Web search providers such as DeepSeek and Tavily are
supported. See [Configuration](docs/configuration.md) for the complete schema.

## Tools and Extensions

### Built-in tools

| Area | Tools |
|---|---|
| Files | `read_file`, `write_file`, `edit_file`, `apply_patch`, `list_dir`, `glob`, `grep`, `read_image` |
| Commands | `run_cmd`, `bg_task`, `job_list`, `job_output`, `job_kill` |
| Web | `web_search`, `web_fetch` |
| Planning and interaction | `todo_write`, `ask_user_question` |
| Agents | `subagent`, `wait_agent`, `list_agents`, `cancel_agent`, `workflow` |
| Other | `memory_search`, `skill` |

Every tool runs through the same pipeline: argument validation, policy checks, approval,
timeout/cancellation and output spill. See [Tools](docs/tools.md) for parameters and error codes.

### Extension points

- **Plugins** — local `.mjs` modules or npm packages that register tools, policies, prompt sections
  and skill directories.
- **Skills** — `SKILL.md` directories; only names and descriptions enter the prompt, while the body
  is loaded on demand.
- **MCP** — stdio JSON-RPC servers whose tools get validation, sandboxing, timeouts and spill
  handling automatically.

Examples live in [`examples/`](examples/). See [Extensions](docs/extensions.md) for APIs.

## Web UI and CLI

The Web UI provides:

- chat and trajectory views
- system prompt, tool definitions and request snapshots
- tool cards, Web search sources and local file reference previews
- plan progress, approvals, runtime settings and capabilities
- GFM table Markdown, streaming output and token usage
- paginated history loading

CLI entry points:

```text
porterai [run] [task...]        Start a new session and run one turn
porterai chat                   Interactive chat
porterai start                  Start the Web UI and open the browser
porterai serve [--port 5678]    Start the Web UI server
porterai resume <id> [task...]  Resume a session and repair a torn tail
porterai sessions               List sessions
porterai replay <id>            Replay a session without calling the model
porterai inspect <id>           Inspect events, surface and token usage
porterai project <id>           Print the UI projection
porterai prompt                 Print assembled system prompt sections
porterai capabilities           Show tools, skills, plugins and MCP
porterai config                 Show effective configuration (secrets masked)
porterai doctor                 Check environment and configuration
porterai demo [scenario]        Run the offline demo
```

See [CLI](docs/cli.md) for the complete command reference.

## Architecture

```text
                 CLI / Web UI / Daemon
                          │
                          ▼
                 PorterAI composition root (src/app.ts)
       config → tool registry → plugins / skills / MCP → memory
                          │
                          ▼
               SessionRuntime (src/runtime.ts)
       model adapter · tool registry · pipeline · prompt · observations
                          │
                          ▼
               runTurn (src/core/loop.ts)
    steps → context injection → compaction → model call → tools
             │                              │
             ▼                              ▼
        SessionLog                     ToolPipeline
        events + surface                validation / sandbox / approval / timeout
             │                              │
             ▼                              ▼
        Projection              built-in tools / MCP / plugins / skills / subagents
```

| Layer | Responsibility | Main locations |
|---|---|---|
| Entrypoints | CLI, Web and daemon share one runtime | `src/cli/`, `src/server/`, `src/longrun/` |
| Composition root | Reads config and assembles tools, plugins, skills, MCP, memory | `src/app.ts` |
| Session | Adapter, tool registry, pipeline, prompt, observations | `src/runtime.ts` |
| Loop | Steps, notices, context, compaction, model and tool scheduling | `src/core/loop.ts` |
| Event log | Append-only events, surface, projection, compaction, recovery | `src/core/session.ts`, `persistence.ts`, `projection.ts` |
| Security boundary | Validation, sandbox, command policy, approval, timeout, redaction, spill | `src/core/pipeline.ts`, `src/security/` |
| Capabilities | Built-in tools, Web providers, plugins, skills, MCP, multi-agent | `src/tools/`, `src/web/`, `src/ext/`, `src/multi/` |

See [Architecture](docs/architecture.md) for the event model, persistence format and extension points.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
node scripts/smoke.mjs
```

`npm test` builds the project and runs the unit and integration tests. The smoke script checks
version, `doctor` and the offline demo through the real CLI. CI runs type checking, tests,
documentation link checks and package dry-run on Windows and Ubuntu with Node 20 and 22, plus a
Windows installer smoke test.

Before contributing, read [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Documentation

| Document | Contents |
|---|---|
| [Getting started](docs/getting-started.md) | Installation, credentials and first task |
| [Architecture](docs/architecture.md) | Modules, event flow, persistence and extension points |
| [CLI](docs/cli.md) | Complete command reference |
| [Configuration](docs/configuration.md) | Fields, precedence and providers |
| [Tools](docs/tools.md) | Tool parameters, error codes and guidance |
| [Security](docs/security.md) | Threat model, sandbox, approval, secrets and SSRF |
| [Extensions](docs/extensions.md) | Plugins, skills and MCP |
| [Multi-agent](docs/multi-agent.md) | Subagents, jobs and workflows |
| [Long-running](docs/long-running.md) | Goals, schedules, memory and daemon |
| [Web UI and API](docs/http-api.md) | HTTP routes, SSE and projections |
| [Design decisions](docs/design-decisions.md) | Architecture decisions |
| [Development](docs/development.md) | Build, test, CI, releases and adding tools |
| [FAQ](docs/faq.md) | Common issues and troubleshooting |

## License

MIT. See [LICENSE](LICENSE).

> Security note: PorterAI is an in-process agent, not an OS-level sandbox. Plugins and MCP servers
> run with your current user permissions. Do not load untrusted plugins or run untrusted tasks
> with `danger-full-access`. See [SECURITY.md](SECURITY.md).
