<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/idaria-readme-header-day.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/media/idaria-readme-header-night.png">
  <img src="docs/media/idaria-readme-header-night.png" alt="idaria: an agentic OS for professionals" width="820">
</picture>

### An Agentic OS for professionals

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)
[![Status: public preview](https://img.shields.io/badge/status-public%20preview-orange.svg)](#status-and-roadmap)
[![Self-hosted](https://img.shields.io/badge/self--hosted-docker%20compose-2496ED.svg?logo=docker&logoColor=white)](#quickstart)
[![TypeScript](https://img.shields.io/badge/built%20with-TypeScript-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![GitHub stars](https://img.shields.io/github/stars/byte5ai/idaria?style=social)](https://github.com/byte5ai/idaria/stargazers)

[**Website**](https://idaria.ai) | [**Quickstart**](#quickstart) | [**Why idaria?**](#why-idaria) | [**Docs**](#documentation) | [**Book a pilot**](https://idaria.ai/contact)

</div>

**idaria is a self-hostable, multiplayer agentic OS that makes AI dependable
enough for real work.** Teams of agents run on infrastructure you own and work
with your people in shared channels. You steer, audit and prove what they do,
with the LLM of your choice.

## Why idaria?

Built for the moment agents meet real work: real data, your own
infrastructure, and answers you have to stand behind.

- 🛡️ **[Privacy Shield](docs/trust-and-privacy.md#controls-and-defaults)**: Let agents work on real customer data. The shield keeps the raw results of data-source tools on your server and hands the model an identity-free digest.
- ✅ **[Answer verification](docs/trust-and-privacy.md#controls-and-defaults)**: Switch it on, and idaria checks euro amounts, dates and invoice references against the run's own sources. `enforce` holds back answers with a refuted claim.
- 🧮 **[Excel from real rows](docs/trust-and-privacy.md#trust--privacy-architecture)**: Get workbooks filled server-side with the real rows, straight from the data source into the file. Sums and pivots stay live Excel formulas.
- 🧾 **[Traces and receipts](docs/trust-and-privacy.md#controls-and-defaults)**: Follow a run step by step in the call-stack viewer. Hash-chained receipts record where the Privacy Shield stepped in.
- 👥 **[Multiplayer by design](docs/teams-multi-agent-identities.md)**: Work with the same agents as a team in web chat, Teams, Slack, Telegram, Discord or WhatsApp, in one shared context.
- 🤖 **[Agent teams](docs/architecture.md)**: Ask once, and an orchestrator hands the turn to the specialist agent that fits it.
- 🧭 **[Conductor workflows](docs/architecture.md#component-map)**: Chain agent, action and human steps into deterministic workflows, with durable approvals, crash-safe resume and a visual designer.
- 🧩 **[No-code builder](docs/creating-plugins.md)**: Describe an agent in plain words, and the Builder generates, typechecks and smoke-tests it. Install it as a hash-pinned ZIP.
- 🔌 **[30 plugins in the hub](https://hub.idaria.ai)**: Connect Microsoft 365, Google Workspace, Odoo, Confluence, GitHub, Dynamics CRM and bexio, and run on Anthropic, OpenAI, Mistral, MiniMax or a local Ollama.
- 🔒 **[Self-hosted and yours](docs/getting-started.md)**: Run it on your own machine with one `docker compose up`: your Postgres, your LLM key, your infrastructure. GDPR-aware, made in the EU.

Every control has a default and a scope. [Trust & privacy](docs/trust-and-privacy.md)
lists both, and a test keeps that page tied to the code.

## The 2-minute pitch

https://github.com/user-attachments/assets/644f9dae-c8a9-44af-a47f-183d2fcdcf34

## Quickstart

Three containers, one command. You need Docker 24+ with Compose v2.

```bash
git clone https://github.com/byte5ai/idaria.git && cd idaria
docker compose up -d                                  # postgres, middleware, admin UI
docker compose logs middleware | grep "setup token"   # one-time token for the first admin
```

Open `http://localhost:3333`, create the first admin with that token, and
connect your LLM under **Admin → LLM access**.

- **Without Docker:** let your AI assistant install the desktop app with
  [one prompt](docs/getting-started.md#no-docker-let-your-ai-assistant-install-it).
- **Next steps:** the first run, optional features, pinned releases and
  troubleshooting are in [Getting started](docs/getting-started.md).
- **Production:** [Deployment](docs/deployment.md) covers Render, Fly.io and your
  own host, plus the two secrets production needs.
- **For your company:** [book a pilot](https://idaria.ai/contact) and run idaria
  on your own data with the team behind it.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/byte5ai/idaria)

## How it works

<div align="center">

<img src="docs/media/idaria-architecture.svg" alt="idaria architecture: channels feed the orchestrator on your infrastructure, which dispatches plugins backed by the knowledge graph, the vault and hash-chained receipts; model requests pass the Privacy Shield to the LLM provider of your choice" width="820">

</div>

Channels hand each turn to the orchestrator, which routes it to specialist
agents and dispatches their tools. Everything below it is a plugin behind
[`@idaria/plugin-api`](middleware/packages/plugin-api), and model requests
pass the Privacy Shield on their way to your LLM provider. The
[architecture overview](docs/architecture.md) walks through the component map
and request flow.

## Two repositories

idaria is split into a backend and an operator UI (ADR
[0364](docs/adr/0364-operator-ui-lives-in-its-own-repository-core-pins-a-commit.md)):

| Repository | Contains | Stack |
|---|---|---|
| [`byte5ai/idaria`](https://github.com/byte5ai/idaria) (this one) | kernel, built-in plugins, desktop shell, deployment files, release pipeline | Node 22, Express, Postgres with pgvector |
| [`byte5ai/idaria-admin`](https://github.com/byte5ai/idaria-admin) | operator UI (admin pages, chat, Builder) | Next.js 16, React 19, next-intl |

The UI talks to the kernel only through the admin API, behind its own
same-origin proxy (`/bot-api/*`). Each core commit pins the UI commit it ships
in [`admin-ui.json`](admin-ui.json). A release builds both images from that
pair and publishes them under one version, so `docker compose up -d` and the
self-updater keep working as before; the UI image is still called
`ghcr.io/byte5ai/idaria-web-ui`.

### Develop from source

You need Node 22.22.x, Docker with Compose v2 and git.

```bash
# 1. Core
git clone https://github.com/byte5ai/idaria.git && cd idaria
cp middleware/.env.example middleware/.env        # optional: set ANTHROPIC_API_KEY

# 2. Operator UI at the pinned commit, checked out into ./web-ui (gitignored)
node scripts/admin-ui-checkout.mjs

# 3. Build and start both from source
docker compose -f docker-compose.yaml -f docker-compose.build.yaml up -d --build
docker compose logs middleware | grep "setup token"
```

The UI is on `http://localhost:3333`, the kernel API on `http://localhost:8080`.

To work on the UI itself, keep the core stack running and start the UI's dev
server from its own clone:

```bash
git clone https://github.com/byte5ai/idaria-admin.git && cd idaria-admin
cp .env.example .env.local                        # MIDDLEWARE_URL=http://127.0.0.1:8080
npm install && npm run dev                        # http://localhost:3400
```

A UI change reaches a release in two steps: merge it in `idaria-admin`, then
open a pull request here that sets `ref` in `admin-ui.json` to the new commit.
[`CONTRIBUTING.md`](CONTRIBUTING.md) has the checks to run before pushing.

### Set it up with a coding agent

Both repositories carry an `AGENTS.md` (loaded by Claude Code through
`CLAUDE.md`, read directly by Codex and others) with the setup steps, the
checks and the rules an agent has to follow. Clone this repository, open it in
your agent and give it this prompt:

```text
Read AGENTS.md, section "Setup für Agenten". Set up idaria for development:
check out the pinned operator UI, build and start the stack from source, wait
until both /health endpoints answer, and give me the setup token and the URLs.
Do not change any tracked file.
```

The agent needs a shell with Docker, Node 22 and git. It reports the one-time
setup token; you create the first admin in the browser yourself.

## Build your own agent

Fork [`idaria-plugin-starter`](https://github.com/byte5ai/idaria-plugin-starter),
fill in your logic, and upload the ZIP in the admin UI. Or describe the agent in
the Builder and let it write the code. The [plugin guide](docs/creating-plugins.md)
covers manifest, packaging and publishing to the [hub](https://hub.idaria.ai).

## Documentation

- [Getting started](docs/getting-started.md): install, first run, optional features, troubleshooting
- [Deployment](docs/deployment.md): Render, Fly.io, your own host, production secrets
- [Trust & privacy](docs/trust-and-privacy.md): what the Privacy Shield, the verifier and receipts cover
- [Architecture](docs/architecture.md): component map and request flow
- [Creating plugins](docs/creating-plugins.md): scaffold, manifest, ZIP, publish
- [Upgrading](docs/upgrading.md): migration steps per version
- [Security architecture](docs/security-architecture.md): the enforcing code paths
- [Design](docs/design.md): Lume, the operator UI's visual language

## Status and roadmap

idaria is a **public preview**. Until `1.0.0`, APIs and database schemas may
change between minor versions, and stability is promised for the documented
plugin API. Production use is supported; upgrades follow the
[upgrade guide](docs/upgrading.md) until an automated migration runner lands
with v1.0.

Next on the roadmap:

- **Plugin marketplace** with discovery and publisher-signed packages (post-1.0)
- **Web IDE** that moves plugin authoring into the management UI (post-1.0)
- **Multi-tenant hosting** as a separate fork, planned beyond v1

## Community

- **Questions and ideas:** [GitHub Discussions](https://github.com/byte5ai/idaria/discussions)
- **Contributing:** [`CONTRIBUTING.md`](CONTRIBUTING.md) covers the dev setup,
  commit convention and pull-request workflow. Changes to the operator UI go to
  [`byte5ai/idaria-admin`](https://github.com/byte5ai/idaria-admin), see
  [Two repositories](#two-repositories). The
  [Code of Conduct](CODE_OF_CONDUCT.md) applies everywhere.
- **Security:** report a vulnerability privately as described in
  [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE). Copyright (c) 2026 byte5 GmbH, maintainer of idaria under the
[`byte5ai`](https://github.com/byte5ai) organisation. The dependency tree is
free of GPL, AGPL and SSPL packages; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
