---
title: Run locally
description: Run the worker from a source checkout.
---

Running from a source checkout is the fastest way to develop or evaluate ReviewPhin. It uses your local Node.js instead of the container image.

## Prerequisites

- Node.js 22.12 or newer.
- pnpm (the repo pins a version through `packageManager`; `corepack enable` picks it up).

Install the programs needed by your [model profiles](../../management/model-profiles/).

| Harness | Programs |
| --- | --- |
| `copilot` (default) | GitHub Copilot CLI |
| `codex` (experimental) | Codex CLI and ripgrep (`rg`) |

For Codex, use the `CODEX_CLI_VERSION` pinned in the Dockerfile. On Windows, ReviewPhin resolves the npm shim to its native executable. For other installations, set `CODEX_CLI_PATH` to the absolute path of `codex.exe`. Set `REVIEWPHIN_RIPGREP_PATH` if `rg` is outside `PATH`.

Follow the [Codex login and profile instructions](../../management/model-profiles/#codex-cli-profile) before running a review.

## 1. Install dependencies

```bash
pnpm install --frozen-lockfile
```

## 2. Configure the environment

Copy the example file and edit it. For local runs the worker reads `.env`:

```bash
cp .env.example .env
```

At minimum, set model authentication. For the Copilot path, set one GitHub token:

```ini title=".env"
GH_TOKEN=github_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

For a BYOK provider, leave `GH_TOKEN` unset and create a [model profile](../../management/model-profiles/) after startup. See [environment variables](../environment-variables/) for every setting.

## 3. Start the worker

Development mode with reload:

```bash
pnpm dev
```

Or build and run the compiled output:

```bash
pnpm build
pnpm start
```

The worker listens on port `3000` by default.

## 4. Check health

```bash
curl http://localhost:3000/healthz
# {"status":"ok"}
```

## 5. Register a project

Use `pnpm cli` from a local checkout wherever the docs write `reviewphin`:

```bash
pnpm cli platform connection add \
  --name main-gitlab \
  --platform gitlab \
  --base-url https://gitlab.example.com \
  --api-token glpat-xxxxxxxx
```

Continue with [platform connections](../../management/platform-connections/) and [tenants](../../management/tenants/).

## 6. Submit a review without a webhook

With the local worker still running, submit a review through the same SQLite database:

```bash
pnpm cli mr review \
  --key https://gitlab.example.com::123 \
  --code-review-id 42 \
  --trigger-text "Review the current changes."
```

The CLI persists the job and watches the already-running worker process it. It does not start another worker. Pressing `Ctrl+C` stops the watch but leaves the job queued or running.

Live log lines appear when the CLI and worker can access the same `RUN_LOG_DIR`. Persisted status and findings remain available when they cannot. See [`mr review`](../../management/cli-reference/#mr-review) for comment selectors, JSON output, and storage overrides.

## Next steps

- To receive platform-triggered reviews, expose the worker with a [tunnel](../exposing-webhooks/#tunnels-for-local-and-docker) before configuring webhooks.
- Previewing the GitHub setup screens without starting the App flow? `pnpm dev` logs a `/github/setup/samples` URL with sample data.
