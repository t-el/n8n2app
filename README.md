<div align="center">

# ⚡ n8n2app

**Turn any n8n workflow into a standalone, deployable app. One command. No n8n server.**

[![npm](https://img.shields.io/npm/v/n8n2app?color=ff6d5a&label=npm)](https://www.npmjs.com/package/n8n2app)
[![CI](https://github.com/t-el/n8n2app/actions/workflows/ci.yml/badge.svg)](https://github.com/t-el/n8n2app/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-3c873a)](https://nodejs.org)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#contributing)

<img src="docs/demo.svg" alt="n8n2app terminal demo" width="820">

</div>

```bash
npx n8n2app my-workflow.json
```

You get a tiny TypeScript project: a [Hono](https://hono.dev) server where every webhook is an endpoint, schedules run on cron, and a clean web UI shows every run step by step. Ship it with Docker, Fly.io, Railway or Vercel.

## 10-second quickstart

```bash
# 1. export your workflow from n8n (⋯ → Download), or use any n8n.io template
npx n8n2app workflow.json            # or: npx n8n2app https://n8n.io/workflows/1234

# 2. run it
cd my-workflow && cp .env.example .env && npm install && npm start
# → http://localhost:3000
```

## Why?

n8n is a great place to **build** automations. It's a heavy way to **ship** one webhook.

| | n8n server | n8n2app |
|---|---|---|
| To run one workflow | editor + server + database + queue | one ~1 MB Node app |
| Boot time | seconds | < 1 s |
| Deploy | VM / k8s / n8n cloud | Docker, Fly.io, Railway, Vercel |
| The logic lives in | a JSON blob in a database | plain TypeScript in git you can review, test and diff |
| Give it to a client | "install n8n first…" | a repo with a UI and a README |

The generated project contains **no n8n code**. It's your workflow, compiled to readable TypeScript you own.

## What you get

```text
my-workflow/
├─ src/workflow.ts          ← your workflow as plain TypeScript (one function per node)
├─ src/runtime/             ← tiny engine: items, expressions, IF/Switch/Merge/Loop, app clients
├─ src/server.ts            ← Hono server: webhooks, cron, API, UI
├─ ui/                      ← React + Tailwind source for the web UI (edit freely)
├─ public/                  ← the prebuilt UI
├─ n8n2app.config.json      ← title, theme, colors, logo, form labels, variables, password
├─ .env.example             ← every credential the workflow needs
├─ Dockerfile  fly.toml  railway.json  vercel.json
└─ README.md                ← endpoints, env vars and the conversion report
```

Every node becomes a small, readable step:

```ts
"Post to Slack": {
  type: "slack",
  run: (ctx) => ctx.each(async ({ $json, $ }) => slack.postMessage({
    channel: "#sales",
    text: `*New lead:* ${$str($('Webhook').item.json.body.name)} scored ${$str($json.message.content.score)}/10`,
  })),
},
```

And you get a conversion report with a coverage score. Nodes that can't be converted yet become **TODO stubs** that pass data through, so it never crashes on an unknown node.

## The UI

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/ui-dark.svg">
  <img src="docs/ui-light.svg" alt="Generated UI" width="820">
</picture>

One clean page with light and dark mode:

- **Header:** the workflow name and logo, plus a live status dot.
- **Run panel:** a form built automatically from the workflow's inputs (inferred from expressions like `$json.body.email`, or set in config), with a Run button. Scheduled workflows show the next run time and a **Run now** button. You can also send raw JSON.
- **Results:** a live, step-by-step timeline with ✓/✗, item counts and durations. Click a step to see its JSON output. The final result sits on top, formatted.
- **History:** a sidebar of past runs, kept in memory and in `data/runs.json`.
- **Settings tab:** view and edit workflow variables at runtime (see [Config hoisting](#config-node-hoisting)).

## Supported nodes

| Category | Nodes |
|---|---|
| **Triggers** | Webhook · Schedule Trigger / Cron · Manual Trigger · Form Trigger · Telegram Trigger · Chat Trigger · Execute Workflow Trigger |
| **Core** | HTTP Request (v1–v4, auth, query, headers, JSON/form/raw bodies) · Code (JavaScript, both modes) · Function / Function Item · IF · Switch (rules & expression) · Filter · Edit Fields / Set (all versions, dot notation, raw JSON) · Merge (append, by position, by fields, all combinations, choose branch) · Split in Batches / Loop Over Items · Wait · Respond to Webhook · Limit · Split Out · Aggregate · Sort · No-Op · RSS Read |
| **AI** | OpenAI (message a model, JSON output, image generation) · Basic LLM Chain · AI Agent (as a single LLM call) with an OpenAI Chat Model. Works with any OpenAI-compatible API through `OPENAI_BASE_URL` (OpenRouter, Groq, Ollama…) |
| **Apps** | Slack (post message) · Gmail (send) · Google Sheets (append, append or update, read, clear) · Telegram (send message/photo/document, chat action, edit, answer callback) · Airtable (create, search, get, update, upsert, delete) · Notion (database page create/get/update, page create/get) |
| **Anything else** | becomes a TODO stub with a warning. [Request a node →](https://github.com/t-el/n8n2app/issues/new?template=node-request.md) |

**Expressions:** `{{ $json.x }}`, `$('Node').item.json` / `.first()` / `.last()` / `.all()`, `$node["Name"].json`, `$input`, `$now` / `$today` (Luxon), `$env`, `$vars`, `$execution`, `$workflow`, `$itemIndex` and any plain JavaScript inside `{{ }}`.

## Customization

### 1. CLI flags

```bash
npx n8n2app workflow.json -o ./lead-bot --title "Lead Bot" --theme dark --color "#6366f1" --logo ./logo.svg
```

| Flag | What it does |
|---|---|
| `-o, --out <dir>` | output directory (default: `./<workflow-name>`) |
| `--title <title>` | app title in the UI |
| `--theme <light\|dark\|system>` | default theme (users can still toggle) |
| `--color <hex>` | brand color |
| `--logo <file>` | logo image copied to `public/` |
| `--no-ui` | API only: no web UI |
| `-f, --force` | regenerate into an existing folder (keeps your `n8n2app.config.json` edits) |
| `--dry-run` | print the conversion report only |
| `--json` | machine-readable report |

### 2. `n8n2app.config.json`

Read at runtime, so edits apply without regenerating:

```jsonc
{
  "title": "Lead Bot",
  "theme": "system",
  "color": "#ff6d5a",
  "logo": "logo.svg",                       // file in public/
  "form": {
    "fields": {
      "email": { "label": "Work email", "placeholder": "jane@company.com", "required": true },
      "notes": { "label": "Anything else?", "type": "textarea" },   // add extra fields
      "debug": { "hidden": true }                                    // hide inferred ones
    }
  },
  "steps": { "hidden": ["Config", "Normalize"] },   // or { "visible": [...] }
  "ui": { "enabled": true, "username": "admin", "password": "" },  // or set UI_PASSWORD
  "variables": {
    "repo": "n8n-io/n8n",
    "githubToken": { "$env": "GITHUB_TOKEN", "secret": true }
  }
}
```

Setting a password (or `UI_PASSWORD`) protects the UI, the API and the Settings tab with basic auth. Webhooks stay public, like in n8n.

### 3. Edit the UI source

`ui/` is plain React + Tailwind (no component library). Change anything, then:

```bash
npm install            # dev dependencies include vite + tailwind
npm run ui:dev         # hot reload, proxies the API to :3000
npm run ui:build       # writes public/
```

## Config node hoisting

Most real workflows start with a **Config** node that holds settings. n8n2app finds it and turns it into real app configuration:

1. **Detection:** a Set / Edit Fields node named like *Config*, *Settings* or *Variables* (any case), or a Set node right after the trigger that holds only static values.
2. **Hoisting:** non-secret values go to `n8n2app.config.json` → `variables`. Secret-looking fields (*key, token, secret, password, apikey*) go to `.env` / `.env.example`, and the config only references the env var.
3. **Rewriting:** `$('Config').item.json.repo`, `$node["Config"].json.repo`, `.first()` and friends become `$config.repo`, read from the runtime config. `$vars.x` works too.
4. **Settings tab:** view and edit the variables while the app is running. Edits are saved to `data/settings.json`, protected by the UI password. Secrets are shown masked and read-only.

See [`examples/config-hoist.json`](examples/config-hoist.json).

## Deploy

| Target | How |
|---|---|
| **Docker** | `docker build -t my-app . && docker run -p 3000:3000 --env-file .env my-app` |
| **Fly.io** | `fly launch --copy-config && fly secrets import < .env && fly deploy` |
| **Railway** | `railway up` (uses the Dockerfile), then add your variables |
| **Vercel** | `vercel deploy`. Webhooks run as a function and schedules use Vercel Cron (`vercel.json` is generated) |

## How it works

```text
workflow.json ──► parse (zod) ──► graph + expressions ──► compile each node ──► project
                   nodes, connections,   {{ }} → TS,          to a TS step          Hono + cron + UI
                   credentials           Config hoisting       or a TODO stub        + deploy configs
```

At runtime a small engine runs the steps in n8n order. Items flow along connections, IF/Switch route items to outputs, Merge waits for its inputs, and Loop Over Items keeps per-node state. Every step is recorded for the UI timeline.

## Use it as a library

```ts
import { generate, compile, parseWorkflow } from "n8n2app";

const report = compile(parseWorkflow(json));   // { coverage, nodes, env, triggers, code, ... }
await generate(json, { out: "./app", title: "My App", ui: true });
```

## Roadmap

- [x] Webhook, Schedule, Manual, Form and Telegram triggers
- [x] Core nodes, OpenAI / LLM chain, Slack, Gmail, Sheets, Telegram, Airtable, Notion
- [x] Config hoisting + Settings UI
- [ ] More apps: Discord, HubSpot, Postgres, Supabase, Stripe
- [ ] AI Agent tools (HTTP / Code tools as function calls)
- [ ] Binary data (files, images)
- [ ] Sub-workflows (Execute Workflow)
- [ ] Python Code nodes
- [ ] `n8n2app watch`: re-generate on change from a running n8n instance
- [ ] Cloudflare Workers target

## Contributing

PRs are very welcome, and **adding a node is the best first PR**:

1. Add a converter in [`src/compile.ts`](src/compile.ts) (the `C` map). It returns the TypeScript for one step.
2. If it talks to an API, add a small client in [`template/src/runtime/apps.ts`](template/src/runtime/apps.ts).
3. Drop a real exported workflow into `examples/`, then run `npm test -- -u` to record the snapshot and add a runtime test with mocked `fetch` in `test/runtime.test.ts`.

```bash
git clone https://github.com/t-el/n8n2app && cd n8n2app
npm install
npm run build        # compiles the CLI and the UI
npm test             # unit + snapshot + runtime tests
npm run test:e2e     # generates an app, installs it, boots it and calls the webhook
```

If it helps you ship, a ⭐ helps others find it.

## License

[MIT](LICENSE) © Taha Elkarroumy. Not affiliated with n8n GmbH. "n8n" is a trademark of its owner.
