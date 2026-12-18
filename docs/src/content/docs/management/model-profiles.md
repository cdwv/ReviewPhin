---
title: Model profiles
description: Configure Codex CLI, Copilot CLI, OpenAI-compatible endpoints, Azure OpenAI, and Anthropic.
---

ReviewPhin selects models through named profiles stored in the database. When no profile is active, the server default harness chooses its own model.

A harness runs the model session. GitHub Copilot CLI (`copilot`) supports native Copilot access and custom endpoints. Codex CLI (`codex`) uses the experimental Codex app server.

Examples use `reviewphin` for readability — see [running the CLI](../#running-the-cli).

## Resolution order

1. `/reviewphin-profile <name>` in the code review description.
2. The tenant profile set with `tenant set-profile`.
3. The database default profile.
4. The server default harness with its own model settings.

## Choose a harness

Review, reply, routing, and memory sessions all use the selected profile's harness. A new profile without a pin follows `REVIEWPHIN_DEFAULT_HARNESS`, which defaults to `copilot`. The upgrade pins all existing profiles to `copilot` so they keep their current behavior.

```bash
reviewphin model-profile add --name team --harness copilot
reviewphin model-profile list
reviewphin model-profile add --name team --clear-harness
reviewphin model-profile check --name team
```

Omitting `--harness` on an update keeps the stored setting. Clearing it restores inheritance. The list shows both the stored and effective harness. If the selected harness cannot run a profile, ReviewPhin reports the error and never switches harnesses automatically.

Use `reviewphin model-profile add --help --harness copilot` to list the supported options. A saved token stays bound to its harness and destination even if the server default changes. When switching harnesses, use `--clear-harness-options` to discard the previous settings. When changing or clearing the endpoint or switching harnesses, explicitly replace a saved token with `--auth-token` or remove it with `--clear-auth-token`.

A retry can resume a saved comment batch only on its original harness. If the harness changes during a partially published batch, restore the original selection before retrying.

Startup checks profile fields without contacting model catalogs. Run `model-profile check` to validate all profiles and their explicit model names. Custom provider catalogs cannot currently be verified, so those checks return a nonzero exit code.

## Codex CLI profile

Codex performs context analysis and writes the review in one agent session. ReviewPhin provides read-only repository tools, Git inspection and project memory where enabled. It logs token counts and tool calls under `openai.codex`. Use `reviewphin metrics sessions --harness codex` to inspect them.

Choose one authentication method.

- **Worker login.** Create a private directory for ReviewPhin and set `CODEX_HOME` to its absolute path. Run `codex login` as the worker user with the same environment, or use `codex login --device-auth` if your organization allows it. See [Docker setup](../../deployment/docker/) for a container login. Restrict access to the directory and renew the login when needed.
- **Profile API key.** Use `--harness codex --auth-token "$OPENAI_API_KEY"` when creating the profile. ReviewPhin stores the key with the profile. Each session and catalog lookup uses a temporary Codex home and leaves the worker login unchanged.

```bash
reviewphin model-profile add --name codex-team --harness codex
reviewphin model-profile available-models --model-profile codex-team
reviewphin model-profile check --name codex-team
```

Assign the profile to a tenant or use `/reviewphin-profile codex-team` in a merge request or pull request description. To pin a model, update the profile with `--review-model` and an ID from its catalog. If the default model exceeds the response budget, try a faster model. Check the catalog before setting a reasoning effort.

Codex profiles reject `--base-url`, `--provider-type` and `--wire-api`. Select `--harness copilot` for the custom endpoint examples below.

## Copilot CLI profile

For non-interactive runs, set one GitHub token variable:

```ini
GH_TOKEN=github_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
# or
GITHUB_TOKEN=github_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
# or
COPILOT_GITHUB_TOKEN=github_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

The token owner needs GitHub Copilot access. If Copilot access comes through an organization or enterprise, Copilot CLI must also be enabled by policy. For local interactive runs, `copilot auth login` can be used instead of a PAT.

Create a native Copilot profile when you want to pin models while keeping Copilot's own backend. Our default examples use `gpt-5.6-terra` with `high` reasoning for reviews, `claude-sonnet-4.6` for chatter, and `gpt-5.6-luna` with `low` reasoning for routing. These are suggested profile settings; they do not change the fallback when no profile is active.

```bash
reviewphin model-profile add \
  --name copilot-default \
  --harness copilot \
  --review-model gpt-5.6-terra \
  --review-reasoning-effort high \
  --text-generation-model claude-sonnet-4.6 \
  --routing-model gpt-5.6-luna \
  --routing-reasoning-effort low \
  --default
```

Before pinning a model, list the catalog available to the current Copilot identity:

```bash
reviewphin model-profile available-models --harness copilot
```

The catalog comes from GitHub Copilot at command time. It can vary by token, account, organization policy, and date. To inspect the credentials stored in a native profile, use `--model-profile`:

```bash
reviewphin model-profile available-models --model-profile copilot-team-a
```

To check a GitHub token before creating a profile, pass it directly:

```bash
reviewphin model-profile available-models --harness copilot --auth-token "$GH_TOKEN"
```

Specify `--harness copilot` for a GitHub token or `--harness codex` for an OpenAI API key. Without `--harness`, the CLI sends the token to the default harness.

ReviewPhin does not store or display a token supplied for this lookup. `--model-profile` and `--auth-token` cannot be used together.

The table includes the model ID, display name, supported reasoning efforts, default effort, and vision support. Use `--output plain` for tab-separated rows or `--output json` for structured output.

## Provider query parameters

Use an absolute `http://` or `https://` URL without embedded credentials or a fragment. Percent-encode spaces (`%20`), double quotes (`%22`), and angle brackets (`%3C` and `%3E`) in paths and query values. ReviewPhin rejects unescaped delimiters in new and saved profiles.

ReviewPhin stores the full `--base-url` in the profile. Use `--auth-token` for credentials. Profile output and new run metadata omit the query string. Changing even one query parameter requires replacing or clearing a saved token.

For Azure, a URL such as `https://my-resource.openai.azure.com?api-version=2025-01-01` with `--provider-type azure` uses Copilot's API version option. Use the version supported by your deployment and keep `api-version` as the only parameter.

For other query strings, ReviewPhin passes the URL through and logs a warning. The bundled Copilot CLI can append the request path after the query string, changing the last parameter. Prefer a query-free gateway URL for those endpoints.

## OpenAI-compatible endpoint

Any provider that exposes an OpenAI-compatible API can be used with `--provider-type openai`.

```bash
reviewphin model-profile add \
  --name byok-llama \
  --harness copilot \
  --base-url http://vllm-host:8000/v1 \
  --provider-type openai \
  --review-model meta-llama/Llama-3.1-8B-Instruct \
  --ignore-missing-model
```

No `--auth-token` is needed when the endpoint runs without an API key. If the endpoint requires one, add `--auth-token <key>`.

For OpenAI's hosted API, use `https://api.openai.com/v1`:

```bash
reviewphin model-profile add \
  --name openai-gpt5.4 \
  --harness copilot \
  --base-url https://api.openai.com/v1 \
  --provider-type openai \
  --auth-token sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
  --review-model gpt-5.4 \
  --text-generation-model gpt-5.4-mini \
  --ignore-missing-model \
  --default
```

## Azure OpenAI

Use the deployment name as `--review-model`.

```bash
reviewphin model-profile add \
  --name azure-gpt5.4 \
  --harness copilot \
  --base-url https://my-resource.openai.azure.com \
  --provider-type azure \
  --auth-token your-azure-api-key \
  --review-model my-gpt5.4-deployment \
  --text-generation-model my-gpt5.4mini-deployment \
  --ignore-missing-model
```

## Anthropic

```bash
reviewphin model-profile add \
  --name anthropic-claude \
  --harness copilot \
  --base-url https://api.anthropic.com \
  --provider-type anthropic \
  --auth-token sk-ant-xxxxxxxxxxxx \
  --review-model claude-opus-4.8 \
  --text-generation-model claude-sonnet-4.6 \
  --ignore-missing-model
```

Use `--wire-api completions` only for compatibility endpoints that do not support the default Responses-style API.

## Review and text models

Use separate models for review, chatter, and routing:

```bash
reviewphin model-profile add \
  --name production \
  --harness copilot \
  --review-model gpt-5.6-terra \
  --review-reasoning-effort high \
  --text-generation-model claude-sonnet-4.6 \
  --routing-model gpt-5.6-luna \
  --routing-reasoning-effort low \
  --default
```

When `--text-generation-model` is omitted, ReviewPhin uses the review model for text generation. The text-generation model is used for lighter work such as memory coalescing and reply text.

## Routing collected requests

Every comment request is classified by a model before ReviewPhin chooses review, memory work, replies, or a combination. The router reads the collected comments together and returns a decision for each one, including whether review should be incremental or full. It respects later corrections and cancellations. ReviewPhin upgrades incremental requests to full when there is no previous review. Discussion references identify concerns to reassess within that scope. The router has no tools or subagents.

Our Copilot examples use `gpt-5.6-luna` with `low` reasoning for routing. Add it to an existing profile:

```bash
reviewphin model-profile add \
  --name production \
  --routing-model gpt-5.6-luna \
  --routing-reasoning-effort low
```

The router uses the profile's provider and credentials. Check `model-profile available-models` with those credentials before selecting a model. Custom endpoints and Azure deployments must supply a model they actually serve; they can inherit the chatter settings instead.

When `routing-model` is unset, the router uses the chatter (text-generation) model. When `routing-reasoning-effort` is unset, it uses the chatter reasoning setting. These defaults are independent: you can select a routing model and inherit chatter reasoning, or override reasoning while using the chatter model. If chatter itself has no explicit model, its existing review-model or harness default also applies to routing. The review reasoning setting is not inherited.

If the selected router fails, ReviewPhin tries the chatter model and its reasoning setting, provided that would be a different model or setting. If that also fails, the job is retried under the normal retry policy. ReviewPhin never substitutes keyword rules for a model decision. Each model attempt has a 20-second response budget shared across output correction attempts; startup and cleanup can add time. Input above 48,000 characters fails visibly without dropping requests. Successful routing and any reason for switching models are recorded in the run's `orchestration/routing.json` artifact.

Clearing `routing-model` with `--clear-routing-model` also clears its reasoning override and restores chatter defaults. Use `--clear-routing-reasoning-effort` to restore only chatter reasoning. Explicit model IDs are checked when saving a profile.

Existing profiles retain their stored model settings during migration. The new routing fields start empty, so those profiles automatically route with their chatter model and reasoning.

## Reasoning effort

Set reasoning effort with `--review-reasoning-effort`, `--text-generation-reasoning-effort`, and `--routing-reasoning-effort`. Accepted values are `low`, `medium`, `high`, and `xhigh`.

```bash
reviewphin model-profile add \
  --name production \
  --harness copilot \
  --review-model gpt-5.6-terra \
  --review-reasoning-effort high \
  --text-generation-model claude-sonnet-4.6 \
  --routing-model gpt-5.6-luna \
  --routing-reasoning-effort low \
  --default
```

Chatter reasoning does not inherit review reasoning, even when chatter uses the review model. Routing reasoning inherits chatter reasoning unless explicitly overridden.

When review or chatter effort is left unset (or cleared), the harness keeps its own default. Unset routing effort inherits chatter effort; if both are unset, the router also uses the harness default.

Clear a previously set effort with the matching clear flag:

```bash
reviewphin model-profile add --name production --clear-review-reasoning-effort
reviewphin model-profile add --name production --clear-text-generation-reasoning-effort
```

If a review or chatter model does not support the chosen reasoning effort, ReviewPhin reports the provider error. Routing first tries the chatter model and reasoning setting, as described above; if that also fails, the job retries.

:::note[Model availability]
The suggested models are examples. Availability depends on the account or organization entitlement of the token or key backing the profile — not every account can use every model or effort. Provider-specific examples use models or deployment names for that endpoint; all models in a profile use the same provider and credentials.
:::

## Save-time model validation

When you create or update a profile, ReviewPhin resolves the complete result first. It then checks every explicit native model against the catalog for that profile's credentials before changing storage. This includes stored model values retained during a partial update.

When a catalog lists supported reasoning levels, ReviewPhin checks the effective effort for each model, including inherited routing settings. An unsupported effort fails even with `--ignore-missing-model`. An empty list leaves the effort unverified.

If an explicit model is missing, or the catalog cannot be loaded, the command fails and leaves both the profile and the current default unchanged. An unset native review model is valid: `null` tells the selected harness to choose its default and does not require a catalog lookup. An unset text-generation model inherits the review model, so the explicit review model is checked once.

Custom providers do not share one reliable model-discovery endpoint or metadata format. ReviewPhin therefore cannot verify their model IDs. Use `--ignore-missing-model` when you have verified a custom provider separately and want to save it anyway, as shown in the examples above. The flag still attempts validation where discovery is supported and prints a warning explaining whether a model was missing or availability could not be verified.

Model discovery runs during `model-profile add` and `model-profile check` for explicitly configured native models. Selecting a stored profile with `model-profile set-default`, assigning it to a tenant, or starting a review does not query the catalog again. If availability changes later, the provider's existing session error and retry behavior applies.

## Updating profiles

Re-run `model-profile add` with the same `--name` to update fields. Nullable fields can be cleared:

```bash
reviewphin model-profile add --name my-profile --clear-base-url --clear-auth-token
```

`--clear-base-url` also clears the stored provider type and wire API. You cannot set new values for provider type or wire API in the same command that clears the base URL.

Updates also validate the effective stored model values. If you deliberately need to retain an unavailable or unverifiable model, include `--ignore-missing-model` on that update.

Full flags for `model-profile` commands are in the [CLI reference](../cli-reference/#model-profile-commands).
