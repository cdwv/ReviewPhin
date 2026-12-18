---
title: CLI reference
description: Complete ReviewPhin command reference.
---

The CLI manages platform connections, tenants, model profiles, and storage from the command line.

**In Docker**, the compiled entrypoint is exposed as the `reviewphin` command:

```bash
docker compose run --rm worker reviewphin <resource> <action> [options]
```

The Docker image registers `reviewphin`; there is no separate global host installation.

**In a local checkout**, use `pnpm cli`:

```bash
pnpm cli <resource> <action> [options]
```

Both invocations accept the same flags. The command examples below show the image command itself. From a host shell with Docker Compose, prefix the example with `docker compose run --rm worker`; from a local checkout, replace `reviewphin` with `pnpm cli`.

## Output modes

Every executable command accepts `--output <pretty|plain|json>`. The default is `pretty`, including when stdout is redirected.

| Mode     | One-time commands                                      | Commands that report progress                                                                 |
| -------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `pretty` | Tables, sections, readable dates, and status labels    | A live terminal view when cursor control is available; an append-only view when redirected    |
| `plain`  | Stable, uncolored labels and ISO timestamps            | Append-only status and activity lines with no ANSI color, cursor movement, or rewritten lines |
| `json`   | One compact JSON object or array followed by a newline | JSON Lines (JSONL), with a `type` discriminator on every independently parseable line         |

`--json` remains available as an alias for `--output json`. Combining it with `--output pretty` or `--output plain` is an error.

Command results are written to stdout. Diagnostics are written to stderr, so JSON stdout can be passed directly to a parser. Errors in JSON mode use this stderr shape:

```json
{ "type": "error", "error": { "name": "Error", "message": "..." } }
```

JSON output uses the same safe projection as the human modes: credentials stay omitted or masked. `NO_COLOR` disables color in pretty mode. Help remains readable usage text regardless of the selected output mode.

Plain and JSON modes never open a confirmation prompt. Destructive commands such as `tenant remove` require `--yes` in those modes and whenever stdin is non-interactive.

## Help

Append `--help` to any command path to show only matching usage entries:

```bash
reviewphin --help
reviewphin tenant --help
reviewphin tenant add --help
```

Help requests exit successfully. Incomplete or unknown commands exit with an error after displaying contextual help. When a recognized command fails, its usage entry is displayed with the error.

---

## Tenant commands

Reusable credentials are registered as platform connections before tenants.

### `platform connection`

```bash
reviewphin platform connection add \
  --name main-gitlab \
  --platform gitlab \
  --base-url https://gitlab.example.com \
  --api-token glpat-xxxxxxxx
```

Bot identity is inferred from the token unless explicitly supplied. The `update`, `remove`, and `describe` commands accept `--connection <name-or-id>`. `list` and `describe` redact connection secrets.

| Flag             | Add required | Description                                                                                                    |
| ---------------- | ------------ | -------------------------------------------------------------------------------------------------------------- |
| `--name`         | Yes          | Globally unique connection name.                                                                               |
| `--platform`     | No           | Platform slug. Defaults to `gitlab`.                                                                           |
| `--base-url`     | Yes          | Base URL of the GitLab instance.                                                                               |
| `--api-token`    | Yes          | API token used for GitLab requests.                                                                            |
| `--bot-user-id`  | No           | Numeric GitLab user ID of the bot. If omitted, it is requested from the GitLab API using the connection token. |
| `--bot-username` | No           | GitLab username used to match direct mentions. If omitted, it is requested from the GitLab API.                |

Provider options, including bot identity, can also be changed with `platform connection update --connection <name-or-id>`.

For GitHub, registration creates an expiring setup link for the GitHub App manifest flow:

```bash
reviewphin platform connection add \
  --platform github \
  --name main-github \
  --owner example-org
```

Set `PUBLIC_URL` in the worker environment before running this command. See [platform connections](../platform-connections/#github) for the full GitHub lifecycle.

Use `--recreate` to issue a fresh setup link without deleting the connection or its tenant assignments. Ordinary GitHub connection updates are rejected because registration changes require an explicit recreate.

#### Removing a GitHub connection

`platform connection remove` prints provider-specific cleanup instructions and then removes only ReviewPhin's local connection record. It does not uninstall or delete the generated GitHub App. Before removing the local connection:

1. Remove all ReviewPhin tenants attached to the connection.
2. In the target account, open **Settings > GitHub Apps** and uninstall the app.
3. In the account that owns the registration, open **Settings > Developer settings > GitHub Apps > Advanced** and delete the registration.
4. Run:

```bash
reviewphin platform connection remove --connection main-github
```

GitLab connection recreate and removal similarly print reminders to remove obsolete project webhooks and revoke dedicated access tokens manually.

### `tenant add`

Register a new GitLab or GitHub tenant. `--platform` defaults to `gitlab`.

```bash
reviewphin tenant add \
  --platform gitlab \
  --connection main-gitlab \
  --project-id 123 \
  --webhook-secret replace-me
```

For GitHub, the assigned connection must have completed App installation:

```bash
reviewphin tenant add \
  --platform github \
  --connection main-github \
  --repository example-org/example-repository
```

During GitHub tenant registration, ReviewPhin scans existing open pull requests and idempotently provisions missing **Run Review** check runs. A failed scan aborts registration; rerunning the command safely retries the backfill.

| Flag                        | Required | Description                                                                                                           |
| --------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `--platform`                | No       | Code review platform slug. Defaults to `gitlab`; custom slugs require loading their provider with `PLATFORM_MODULES`. |
| `--connection`              | Yes      | Globally unique connection name or id. It must be ready and match the tenant platform.                                |
| `--project-id`              | GitLab   | Numeric GitLab project ID.                                                                                            |
| `--webhook-secret`          | GitLab   | Value expected in the `X-Gitlab-Token` header for this project's webhooks.                                            |
| `--repository`              | GitHub   | Repository in `owner/repo` form, resolved through the configured GitHub App installation.                             |
| `--model-profile`           | No       | Assign a named model profile to this tenant at registration time.                                                     |
| `--sqlite-database-path`    | No       | Override the SQLite file path instead of reading `SQLITE_DATABASE_PATH` from `.env`.                                  |
| `--storage-provider-module` | No       | Override the storage adapter module instead of reading `STORAGE_PROVIDER_MODULE` from `.env`.                         |

For non-built-in platforms, set `PLATFORM_MODULES` in the environment before running `tenant add`; CLI platform registration uses the same comma-separated module list as the server. See [custom platform providers](../../development/custom-platforms/#loading-platform-modules).

---

### `tenant list`

Print all registered tenants.

```bash
reviewphin tenant list
```

The pretty view is a table and includes the recognizable platform connection name. JSON returns an array whose records include `id`, `key`, `platform`, `platformConnectionId`, `platformConnectionName`, and `modelProfileName`.

| Flag                        | Required | Description                  |
| --------------------------- | -------- | ---------------------------- |
| `--sqlite-database-path`    | No       | Override the SQLite path.    |
| `--storage-provider-module` | No       | Override the storage module. |

---

### `tenant set-profile`

Assign an existing model profile to a tenant.

```bash
reviewphin tenant set-profile \
  --key https://gitlab.example.com::123 \
  --model-profile byok-gpt5.4
```

| Flag                        | Required | Description                                 |
| --------------------------- | -------- | ------------------------------------------- |
| `--tenant-id`               | Yes\*    | Internal tenant ID (ULID).                  |
| `--key`                     | Yes\*    | Stable tenant key printed by `tenant list`. |
| `--model-profile`           | Yes      | Name of the profile to assign.              |
| `--sqlite-database-path`    | No       | Override the SQLite path.                   |
| `--storage-provider-module` | No       | Override the storage module.                |

\* Provide either `--tenant-id` or `--key`.

---

### `tenant clear-profile`

Remove the model profile assignment from a tenant (falls back to the database default).

```bash
reviewphin tenant clear-profile \
  --key https://gitlab.example.com::123
```

| Flag                        | Required | Description                                 |
| --------------------------- | -------- | ------------------------------------------- |
| `--tenant-id`               | Yes\*    | Internal tenant ID (ULID).                  |
| `--key`                     | Yes\*    | Stable tenant key printed by `tenant list`. |
| `--sqlite-database-path`    | No       | Override the SQLite path.                   |
| `--storage-provider-module` | No       | Override the storage module.                |

\* Provide either `--tenant-id` or `--key`.

---

### `tenant remove`

Deregister a tenant and clean up its data. Prints a deletion summary (database rows, run-log directories, hydrated workspaces) and asks for confirmation before deleting. Pass `--yes` to skip confirmation.

```bash
reviewphin tenant remove \
  --key https://gitlab.example.com::123 \
  --yes
```

| Flag                        | Required | Description                                                                  |
| --------------------------- | -------- | ---------------------------------------------------------------------------- |
| `--tenant-id`               | Yes\*    | Internal tenant ID (ULID).                                                   |
| `--key`                     | Yes\*    | Stable tenant key printed by `tenant list`.                                  |
| `--sqlite-database-path`    | No       | Override the SQLite path.                                                    |
| `--storage-provider-module` | No       | Override the storage module.                                                 |
| `--workspace-root`          | No       | Override the workspace scratch root (default: `WORKSPACE_ROOT` from `.env`). |
| `--run-log-dir`             | No       | Override the run-log root (default: `RUN_LOG_DIR` from `.env`).              |
| `--yes`                     | No       | Skip the interactive confirmation prompt.                                    |

\* Provide either `--tenant-id` or `--key`.

---

## Model profile commands

Model profiles store LLM provider configuration. ReviewPhin selects the model configuration in this order.

1. `/reviewphin-profile <name>` directive in the code review description (the merge request description in GitLab today)
2. the tenant's assigned profile
3. the database default profile
4. the server default harness with its own model settings

See [model profiles](../model-profiles/) for provider-specific examples.

### `model-profile available-models`

List models using the selected harness login, a named profile or a token supplied for this request.

```bash
reviewphin model-profile available-models
reviewphin model-profile available-models --harness copilot
reviewphin model-profile available-models --model-profile copilot-team-a
reviewphin model-profile available-models --harness copilot --auth-token "$GH_TOKEN"
```

Use `--harness <id>` to override the server default for this lookup. A named profile supplies both the harness and credentials, so `--model-profile` cannot be combined with `--harness` or `--auth-token`. A direct token is not stored or included in output.

Pretty output is a table with Model, Name, Reasoning, Default effort, and Vision columns. Plain output has one tab-separated row per model in that order. JSON has the following shape:

```json
{
  "source": "github-copilot",
  "models": [
    {
      "id": "gpt-5.4",
      "name": "GPT-5.4",
      "supportedReasoningEfforts": ["low", "medium", "high"],
      "defaultReasoningEffort": "medium",
      "supportsVision": true
    }
  ]
}
```

Models are sorted by ID. Catalog or authentication failures exit with code 1; JSON errors use `model_catalog_unavailable`. Discovery is unavailable for custom-provider profiles.

| Flag                        | Required | Description                                                       |
| --------------------------- | -------- | ----------------------------------------------------------------- |
| `--harness`                 | No       | Choose the harness for this lookup. Choose `copilot` or `codex`. |
| `--model-profile`           | No       | Use credentials from this named native profile.                   |
| `--auth-token`              | No       | Send a token to the selected harness for this lookup only. Specify `--harness copilot` for a GitHub token or `--harness codex` for an OpenAI API key. |
| `--sqlite-database-path`    | No       | Override the SQLite path when `--model-profile` is used.          |
| `--storage-provider-module` | No       | Override the storage module when `--model-profile` is used.       |

---

### `model-profile add`

Use `reviewphin model-profile add --help --harness copilot` to see the shared flags and the options declared by Copilot. Updates use the stored pin unless you change or clear it. Unknown flags and conflicting set and clear options fail before model discovery.


Create or update a named model profile.

```bash
# GitHub Copilot with the suggested review, chatter, and routing models
reviewphin model-profile add \
  --name copilot-default \
  --harness copilot \
  --review-model gpt-5.6-terra \
  --review-reasoning-effort high \
  --text-generation-model claude-sonnet-4.6 \
  --routing-model gpt-5.6-luna \
  --routing-reasoning-effort low \
  --default

# BYOK: self-hosted vLLM
reviewphin model-profile add \
  --name byok-llama \
  --harness copilot \
  --base-url http://vllm-host:8000/v1 \
  --provider-type openai \
  --review-model meta-llama/Llama-3.1-8B-Instruct \
  --text-generation-model meta-llama/Llama-3.1-8B-Instruct \
  --ignore-missing-model

# BYOK: Azure OpenAI
reviewphin model-profile add \
  --name azure-gpt5.4 \
  --harness copilot \
  --base-url https://my-resource.openai.azure.com \
  --provider-type azure \
  --auth-token your-azure-key \
  --review-model my-gpt5.4-deployment \
  --text-generation-model my-gpt5.4mini-deployment \
  --ignore-missing-model
```

| Flag                                       | Required | Description                                                                                                       |
| ------------------------------------------ | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `--name`                                   | Yes      | Stable profile name. Used in `--model-profile` flags and `/reviewphin-profile` MR directives.                     |
| `--harness`                                | No       | Pin the profile to a harness. Choose `copilot` or `codex`. |
| `--clear-harness-options`                  | No       | Remove all harness-specific settings before applying new ones. To change the destination of a stored token, also pass `--clear-auth-token` or `--auth-token`. |
| `--clear-harness`                          | No       | Follow `REVIEWPHIN_DEFAULT_HARNESS` instead of keeping a pin. |
| `--base-url`                               | No       | HTTP or HTTPS endpoint without embedded credentials or fragments. See [provider query parameters](../model-profiles/#provider-query-parameters). Leave unset for native Copilot CLI profiles.                                              |
| `--provider-type`                          | No       | `openai`, `azure`, or `anthropic`. Requires `--base-url`.                                             |
| `--wire-api`                               | No       | `responses` or `completions`. Defaults to `responses` for BYOK profiles.                                          |
| `--auth-token`                             | No       | API key for Codex or a custom provider, or an override GitHub PAT for Copilot profiles. Always masked in CLI output.       |
| `--review-model`                           | No       | Model identifier for review runs. Required when `--base-url` is set.                                              |
| `--text-generation-model`                  | No       | Model for memory coalescing and lightweight generation. Defaults to `--review-model` when omitted.                |
| `--routing-model`                          | No       | Model for classifying collected comments. Unset inherits the chatter model.                    |
| `--routing-reasoning-effort`               | No       | Routing effort: `low`, `medium`, `high`, or `xhigh`. Unset inherits chatter effort.                                    |
| `--review-reasoning-effort`                | No       | Reasoning effort for review runs: `low`, `medium`, `high`, or `xhigh`. Omitted from the session when unset.       |
| `--text-generation-reasoning-effort`       | No       | Reasoning effort for text-generation runs. Independent of the review effort; omitted from the session when unset. |
| `--default`                                | No       | Mark this profile as the database default.                                                                        |
| `--ignore-missing-model`                   | No       | Save after a missing model or unavailable validation, with a warning. Validation is still attempted.              |
| `--clear-base-url`                         | No       | Clear the stored base URL. Also clears provider type and wire API; cannot be combined with new values for either. |
| `--clear-provider-type`                    | No       | Clear the stored provider type.                                                                                   |
| `--clear-wire-api`                         | No       | Clear the stored wire API setting.                                                                                |
| `--clear-auth-token`                       | No       | Clear the stored auth token.                                                                                      |
| `--clear-review-model`                     | No       | Clear the stored review model.                                                                                    |
| `--clear-text-generation-model`            | No       | Clear the stored text-generation model.                                                                           |
| `--clear-routing-model`                    | No       | Clear routing model and reasoning overrides; restore chatter defaults.                                                                     |
| `--clear-routing-reasoning-effort`         | No       | Clear routing effort; inherit chatter effort.                                                                                        |
| `--clear-review-reasoning-effort`          | No       | Clear the stored review reasoning effort (revert to the harness default).                                         |
| `--clear-text-generation-reasoning-effort` | No       | Clear the stored text-generation reasoning effort (revert to the harness default).                                |
| `--sqlite-database-path`                   | No       | Override the SQLite path.                                                                                         |
| `--storage-provider-module`                | No       | Override the storage module.                                                                                      |

A field flag and its matching `--clear-*` flag cannot be used together. Re-running `add` updates only the fields present on the command line.

Before writing, the command validates all explicit models in the complete resulting profile. A missing model uses JSON error code `model_not_found`; unavailable discovery uses `model_validation_unavailable`. Either failure leaves the target profile and current default unchanged. A null native review model uses the selected harness default and needs no check. A null text-generation model inherits the review model.

Successful JSON adds `modelValidation` with `status`, sorted `checkedModels`, and sorted `missingModels`. Status is `validated`, `not_required`, `ignored_missing`, or `ignored_unavailable`. Custom providers currently require `--ignore-missing-model` because their catalogs cannot be verified through one common discovery contract.

---

### `model-profile check`

Check every profile or select one with `--name`. The command validates harness settings and checks explicit native model IDs using each profile's credentials. It leaves profile settings unchanged.

```bash
reviewphin model-profile check
reviewphin model-profile check --name team --output json
```

The command exits nonzero for invalid settings, missing models, or unavailable catalogs, including custom providers. JSON returns an array with `name`, `effectiveHarness`, `ok`, and either `validation` or `error`. Use `--sqlite-database-path` or `--storage-provider-module` to select storage.

---

### `model-profile list`

Print all model profiles. The stored `harness` is `null` in JSON when the profile follows the server default. The `effectiveHarness` field shows which harness the profile will use. The `harnessOptions` field shows its public settings and display defaults.

```bash
reviewphin model-profile list
```

The pretty view marks the default profile with a checkmark. JSON returns an array; each entry includes `name`, provider settings, `reviewModel`, `textGenerationModel`, `reviewReasoningEffort`, `textGenerationReasoningEffort` (each `null` when unset), `isDefault`, and a masked `authToken`.

| Flag                        | Required | Description                  |
| --------------------------- | -------- | ---------------------------- |
| `--sqlite-database-path`    | No       | Override the SQLite path.    |
| `--storage-provider-module` | No       | Override the storage module. |

---

### `model-profile set-default`

Mark an existing profile as the database default.

```bash
reviewphin model-profile set-default --name byok-llama
```

This command does not revalidate the profile's models. Save-time validation occurs only in `model-profile add`.

| Flag                        | Required | Description                  |
| --------------------------- | -------- | ---------------------------- |
| `--name`                    | Yes      | Profile name.                |
| `--sqlite-database-path`    | No       | Override the SQLite path.    |
| `--storage-provider-module` | No       | Override the storage module. |

---

### `model-profile clear-default`

Remove the default flag from all profiles. Runs without another profile use the server default harness.

```bash
reviewphin model-profile clear-default
```

| Flag                        | Required | Description                  |
| --------------------------- | -------- | ---------------------------- |
| `--sqlite-database-path`    | No       | Override the SQLite path.    |
| `--storage-provider-module` | No       | Override the storage module. |

---

### `model-profile remove`

Delete a named model profile. Fails if a tenant still references this profile.

```bash
reviewphin model-profile remove --name byok-llama
```

| Flag                        | Required | Description                  |
| --------------------------- | -------- | ---------------------------- |
| `--name`                    | Yes      | Profile name to remove.      |
| `--sqlite-database-path`    | No       | Override the SQLite path.    |
| `--storage-provider-module` | No       | Override the storage module. |

---

## Storage commands

### `storage migrate`

Copy all data from one storage adapter to another. Useful for migrating from SQLite to a custom adapter, or between SQLite databases. See [storage & migration](../../deployment/storage/#migrating-between-adapters) for guidance.

```bash
reviewphin storage migrate \
  --from-storage-provider-module sqlite \
  --from-sqlite-database-path ./data/old.sqlite \
  --to-storage-provider-module @my-org/reviewphin-postgres \
  --to-sqlite-database-path ./data/new.sqlite
```

`source-*` is an alias for `from-*`, and `destination-*` is an alias for `to-*`.

JSON mode is a JSONL stream. It emits `migration_step_started` and `migration_progress` records, followed by one `migration_completed` record with provider identities, per-store counts, and the total. Plain mode prints the same transitions without rewriting earlier output.

| Flag                             | Required | Description                                                          |
| -------------------------------- | -------- | -------------------------------------------------------------------- |
| `--from-storage-provider-module` | Yes      | Source adapter module path or package name.                          |
| `--from-sqlite-database-path`    | No       | Source SQLite path (when the source is the built-in SQLite adapter). |
| `--to-storage-provider-module`   | Yes      | Target adapter module path or package name.                          |
| `--to-sqlite-database-path`      | No       | Target SQLite path (when the target is the built-in SQLite adapter). |

---

## Review commands

### `mr review`

Submit a review to the persisted queue without exposing a webhook. A separate ReviewPhin runner connected to the same storage backend must already be running; this command never starts a server or review worker.

```bash
reviewphin mr review \
  --key https://gitlab.example.com::123 \
  --trigger-comment-url \
    https://gitlab.example.com/group/project/-/merge_requests/42#note_9001
```

You can also submit a new instruction that is not attached to a platform comment:

```bash
reviewphin mr review \
  --tenant-id tenant_01ABC \
  --code-review-id 42 \
  --trigger-text "Focus on authorization boundary regressions."
```

Exactly one tenant selector and one trigger selector are required.

| Flag                        | Required  | Description                                                                                                 |
| --------------------------- | --------- | ----------------------------------------------------------------------------------------------------------- |
| `--tenant-id`               | Yes\*     | Internal tenant ID.                                                                                         |
| `--key`                     | Yes\*     | Stable tenant key printed by `tenant list`.                                                                 |
| `--trigger-comment-url`     | Yes\*\*   | Canonical GitLab merge request note or GitHub pull request comment URL.                                     |
| `--trigger-comment-id`      | Yes\*\*   | Positive platform comment ID. Requires `--code-review-id`.                                                  |
| `--trigger-text`            | Yes\*\*   | Review instruction. It is trimmed and must not be empty. Requires `--code-review-id`.                       |
| `--trigger-text-file`       | Yes\*\*   | UTF-8 instruction file, resolved from the current directory. Requires `--code-review-id`.                   |
| `--code-review-id`          | Sometimes | Positive merge request IID or pull request number. A comment URL supplies it; an explicit value must match. |
| `--force-new`               | No        | Create a distinct job for a comment that would otherwise reuse its canonical job.                           |
| `--no-publish`              | No        | Run a local test: store the review result without publishing anything to the code-hosting platform.         |
| `--no-comment`              | No        | Exact alias for `--no-publish`.                                                                             |
| `--report`, `-r`            | No        | Write the completed local-test result as Markdown to this path, replacing an existing file.                 |
| `--watch`                   | No        | Watch persisted job and run state. This is the default.                                                     |
| `--no-watch`                | No        | Return after persistence without waiting.                                                                   |
| `--sqlite-database-path`    | No        | Override the SQLite path.                                                                                   |
| `--storage-provider-module` | No        | Override the storage adapter module.                                                                        |
| `--run-log-dir`             | No        | Location where the watcher looks for live `app.ndjson` logs. Defaults to `RUN_LOG_DIR`.                     |

\* Provide either `--tenant-id` or `--key`.

\*\* Provide one of the four trigger selectors.

Supported comment URLs are:

```text
https://<gitlab-host>/<project>/-/merge_requests/<iid>#note_<note-id>
https://<github-host>/<owner>/<repo>/pull/<number>#issuecomment-<comment-id>
https://<github-host>/<owner>/<repo>/pull/<number>#discussion_r<comment-id>
```

ReviewPhin verifies the URL against the resolved tenant and fetches the comment through that platform connection. Unsupported URL shapes should be submitted with `--trigger-comment-id` and `--code-review-id`.

Comment submissions use the same deduplication identity as webhook submissions. Repeating one reuses the existing job, including a terminal job; `--force-new` derives a distinct identity. Text instructions always include a new local request ID and therefore always create a fresh job.

`--no-publish` (or its exact alias, `--no-comment`) marks the review as a local test. The runner still reads the platform context, performs the review, and stores the completed result, but it does not mutate the platform: no reactions, comments, replies, review/check statuses, or platform-backed memory writes are published. A local test has a separate deduplication identity from an otherwise identical published review, so it cannot accidentally reuse a result that was already published.

After a local test completes, the CLI loads the stored result. Without `--report`, it prints a formatted report to the terminal. With `--report <path>` or `-r <path>`, it writes the same result as UTF-8 Markdown and replaces the file if it already exists. The report path is local to the CLI and is never sent to the runner. `--report` requires `--no-publish` or `--no-comment`; it cannot be combined with `--no-watch`, because the CLI must wait for the stored result before writing the file. These combinations are validated before the job is queued.

Watch mode follows the job through retries. **Elapsed** counts time since you started watching, including queue time and retry delays. When the job has multiple runs, **Run** shows the attempt number. Each reviewer prompt has a default timeout of 10 minutes, including time spent on tool calls. To change it, set `REVIEWPHIN_HARNESS_TIMEOUT_MS` in milliseconds and restart the runner. An existing `COPILOT_TIMEOUT_MS` still applies when the new setting is unset.

On an interactive terminal, pretty mode uses a temporary screen. The dashboard reflows when you resize the window and prioritizes status and recent activity when space is limited. When the job finishes, the terminal returns to its previous screen and prints the final dashboard once. Plain output and redirected pretty output remain append-only.

The watcher tails live logs only when the configured run-log directory is locally accessible or shared with the runner. Missing live logs do not affect persisted status or findings. Leaving watch mode with `SIGINT` or `SIGTERM` does not cancel the job.

With `--output json`, watch mode emits JSONL events: `review_submitted`, `job_status`, `run_status`, `activity`, and a final `review_completed`. A successful local test without `--report` then emits a `review_result` event containing the stored result. Activity events retain a safe projection of up to four scalar log-data fields; nested values are omitted and credential-like fields are redacted. Human-readable activity details use the same projection. `--no-watch --output json` is not a stream and returns exactly one summary object.

The final summary contains `jobId`, `created`, `jobStatus`, `runId`, `runStatus`, `runLogDirectory`, `findingCount`, `error`, and `liveLogsAvailable`. Exit code `0` means a no-watch submission succeeded or a watched job completed. Validation and operational errors, or watched jobs ending as failed, cancelled, or expired, return `1`; interrupted watches return `130` for `SIGINT` and `143` for `SIGTERM`.

### `mr report`

Display completed review reports stored for a tenant. Reports include published reviews and local runs created with `--no-publish` or `--no-comment`.

```bash
reviewphin mr report \
  --key https://gitlab.example.com::123 \
  --from 2026-07-01
```

Without a result filter, the command displays every stored report for the tenant, newest first. Completed interaction runs without a review result, such as reply-only runs, are omitted.

| Flag                        | Required | Description                                                                                                                |
| --------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `--key`                     | Yes      | Stable tenant key printed by `tenant list`.                                                                                |
| `--from`                    | No       | Include reports completed on or after this date (`YYYY-MM-DD`, UTC).                                                       |
| `--latest`                  | No       | Display only the newest report after applying the other filters. Cannot be combined with `--limit`.                        |
| `--limit`                   | No       | Display at most this many reports. Must be a positive integer and cannot be combined with `--latest`.                      |
| `--code-review-id`          | No       | Include only this merge request IID or pull request number.                                                                |
| `--code-review`             | No       | Alias for `--code-review-id`.                                                                                              |
| `--trigger-type`            | No       | Include only `manual-review`, `direct-mention`, `follow-up-comment`, or `summary-follow-up` reports.                       |
| `--type`                    | No       | Alias for `--trigger-type`.                                                                                                |
| `--publication-mode`        | No       | Include only `publish` or `no-publish` reports.                                                                            |
| `--report`, `-r`            | No       | Write the matching reports as one UTF-8 Markdown document, replacing an existing file. No file is written when none match. |
| `--sqlite-database-path`    | No       | Override the SQLite path.                                                                                                  |
| `--storage-provider-module` | No       | Override the storage adapter module.                                                                                       |

Trigger-type filters use persisted run metrics and fall back to trigger metadata where the type is unambiguous. Historical reports without either source remain visible as type `unknown`, but do not match a trigger-type filter.

Historical results that use the former `threadId` name in prior-discussion dispositions remain readable. Disposition entries without either the current or former identifier are ignored because they do not affect the displayed findings.

Human-readable reports identify the tenant, merge request or pull request, completion time, trigger and publication modes, head SHA, job, and run. Suggested changes show the filename, line range, and replacement. When the stored code-review snapshot contains those lines, the report also shows the exact code being replaced.

With `--output json`, the command returns an array of report objects. Each object contains the recorded provider, model, profile name, stored result and a `suggestedChanges` array with `path`, `startLine`, `endLine`, `replacedText`, and `replacement`. `replacedText` is `null` when the stored diff does not contain the complete suggested range. With `--report`, JSON output instead includes the resolved report path, count, and matching report objects.

---

## Diagnostic commands

### `mr describe`

Print the hydrated code review context for a given code review. Useful for debugging review inputs without triggering a full review. The command accepts the provider-neutral tenant key and code review identifier.

```bash
reviewphin mr describe \
  --key https://gitlab.example.com::123 \
  --code-review-id 42 \
  --output json
```

| Flag                           | Required | Description                                                                 |
| ------------------------------ | -------- | --------------------------------------------------------------------------- |
| `--tenant-id`                  | Yes\*    | Internal tenant ID (ULID).                                                  |
| `--key`                        | Yes\*    | Stable tenant key printed by `tenant list`.                                 |
| `--code-review-id`             | Yes      | Code review ID. For GitLab this is the merge request IID (the `!N` number). |
| `--merge-request-iid`          | No       | GitLab-compatible alias for `--code-review-id`.                             |
| `--current-interaction-job-id` | No       | Attach a specific interaction job ID to the context.                        |
| `--trigger-comment-id`         | No       | Simulate a specific trigger comment.                                        |
| `--trigger-comment-action`     | No       | `create` or `update`.                                                       |
| `--trigger-comment-updated-at` | No       | ISO timestamp for the simulated trigger.                                    |
| `--trigger-comment-body`       | No       | Body text for the simulated trigger comment.                                |
| `--sqlite-database-path`       | No       | Override the SQLite path.                                                   |
| `--storage-provider-module`    | No       | Override the storage module.                                                |

\* Provide either `--tenant-id` or `--key`.

If you provide `--trigger-comment-action`, `--trigger-comment-updated-at`, or `--trigger-comment-body`, also provide `--trigger-comment-id`. For `--trigger-comment-action update`, provide at least one dedupe input: `--trigger-comment-updated-at` or `--trigger-comment-body`.

---

### `metrics sessions`

Print metrics from configured storage. Each harness declares its usage units. Reports group sessions by harness and unit and keep sessions without reported usage separate.

Codex reports tokens and tool calls without a billing unit. Copilot records only AI credits for new sessions. An explicit zero means the session used no credits. If the SDK omits credit usage, the amount is unknown and token counts are still recorded. Premium requests are deprecated. Historical totals remain available in their own group.

```bash
reviewphin metrics sessions
```

| Flag                        | Required | Description                                                                     |
| --------------------------- | -------- | ------------------------------------------------------------------------------- |
| `--harness`                 | No       | Filter by registered ID such as `copilot` or a stored metrics name such as `github.copilot-sdk`. |
| `--connection`              | No       | Include only tenants assigned to this globally unique platform connection name. |
| `--from`                    | No       | Include runs started on or after this UTC calendar date (`YYYY-MM-DD`).         |
| `--to`                      | No       | Include runs started on or before this UTC calendar date (`YYYY-MM-DD`).        |
| `--all-sessions`            | No       | Show the detailed per-run session table in human-readable output.               |
| `--sqlite-database-path`    | No       | Override the SQLite path.                                                       |
| `--storage-provider-module` | No       | Override the storage module.                                                    |

By default, human-readable output shows the summary, model, session-type, tenant, and platform-connection tables without the potentially long per-run list. On capable terminals, it also charts monthly model usage plus usage by tenant and connection; sessions without reported usage are charted by session count. Add `--all-sessions` when you need the detailed per-run table. Structured output always includes per-run rows, distribution summaries, model totals, monthly model series, session-type totals, tenant totals, and connection totals for every unit. Human-readable output converts GitHub nano-AI units to AI credits for display. Stored values remain exact.

### `metrics collect`

Import supported historical session files into configured storage.

```bash
reviewphin metrics collect --run-log-dir ./data/run-logs
```

| Flag                        | Required | Description                                                     |
| --------------------------- | -------- | --------------------------------------------------------------- |
| `--run-log-dir`             | No       | Override the run-log root (default: `RUN_LOG_DIR` from `.env`). |
| `--dry-run`                 | No       | Count imports and updates without writing them.                 |
| `--sqlite-database-path`    | No       | Override the SQLite path.                                       |
| `--storage-provider-module` | No       | Override the storage module.                                    |

Collection upserts by interaction run, harness, and harness-native session key. A matching stored record is updated from the file unless it uses a deprecated unit. Replaying a Copilot log leaves existing premium-request rows unchanged and never converts legacy costs into credits. Unknown interaction runs and files without usable session identity are skipped. Collection never moves or deletes source files, and collecting unchanged files again makes no data changes.
