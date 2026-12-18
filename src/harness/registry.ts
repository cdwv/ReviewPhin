import { repositoryTools } from "./host-tools/repository.js";
import type { HarnessDefinition } from "./adapter.js";
import type { ProjectMemoryService } from "../memory/service.js";
import { projectMemoryToolInputSchema } from "../memory/types.js";
import { renderPrompt } from "../prompts/instruction-renderer.js";
import {
  executeGitReadonly,
  gitReadonlyParameters,
  type GitReadonlyExecutionContext,
} from "./git-readonly.js";
import type {
  HarnessSubagentId,
  HarnessToolId,
  RepositoryToolId,
} from "./types.js";

export interface HostTool {
  name: HarnessToolId;
  description: string;
  parameters: Record<string, unknown>;
  handler(args: unknown): Promise<string>;
}

export interface ResolvedHarnessTools {
  hostTools: HostTool[];
  enabledToolIds: HarnessToolId[];
}

interface HarnessRegistryContext {
  repositoryTools: HarnessDefinition["capabilities"]["repositoryTools"];
  workingDirectory: string | undefined;
  ripgrepPath: string;
  signal: AbortSignal;
  memoryService?: ProjectMemoryService | null | undefined;
  gitReadonly?: GitReadonlyExecutionContext | null | undefined;
}

const REVIEW_READ_ONLY_TOOL_IDS: HarnessToolId[] = [
  "glob",
  "rg",
  "view",
  "skill",
  "git_readonly",
];

export function isInspectionTool(name: string): boolean {
  return REVIEW_READ_ONLY_TOOL_IDS.some((id) => id === name);
}

export function resolveHarnessTools(
  toolIds: HarnessToolId[],
  context: HarnessRegistryContext,
): ResolvedHarnessTools {
  const selectedToolIds = dedupePreservingOrder(toolIds);
  const isRepositoryTool = (id: HarnessToolId): id is RepositoryToolId =>
    Object.hasOwn(context.repositoryTools, id);
  const hostTools = repositoryTools(
    context.workingDirectory,
    selectedToolIds.filter(
      (id) => isRepositoryTool(id) && context.repositoryTools[id] === "host",
    ),
    context.ripgrepPath,
    context.signal,
  );
  const enabledToolIds: HarnessToolId[] = [];

  for (const toolId of selectedToolIds) {
    if (isRepositoryTool(toolId)) {
      if (
        context.repositoryTools[toolId] === "native" ||
        hostTools.some((tool) => tool.name === toolId)
      )
        enabledToolIds.push(toolId);
      continue;
    }

    if (toolId === "git_readonly" && context.gitReadonly) {
      const gitReadonly = context.gitReadonly;
      hostTools.push({
        name: "git_readonly",
        description:
          "Inspect the prepared review repository with fixed read-only Git operations and trusted base/head revisions",
        parameters: gitReadonlyParameters,
        handler: async (args) => executeGitReadonly(args, gitReadonly),
      });
      enabledToolIds.push("git_readonly");
      continue;
    }

    if (toolId !== "add_memory_entry" || !context.memoryService) {
      continue;
    }

    hostTools.push({
      name: "add_memory_entry",
      description:
        "Persist durable project knowledge into the selected ReviewPhin project memory backend",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["memory", "rationale"],
        properties: {
          memory: {
            type: "string",
            description:
              "One durable project fact, preference, convention, or team policy to remember",
          },
          rationale: {
            type: "string",
            description:
              "Why this is long-term useful project memory instead of a one-off review detail",
          },
          supersedes: {
            type: "array",
            items: {
              type: "string",
            },
            description:
              "Existing memory entries that should be replaced by the new memory",
          },
        },
      },
      handler: async (args) => {
        const memoryService = context.memoryService;
        if (!memoryService) {
          throw new Error("Project memory service was not configured");
        }
        const input = projectMemoryToolInputSchema.parse(args);
        const result = await memoryService.addEntry(input, context.signal);

        return result.changed
          ? `Project memory ${result.action}; it now contains ${result.memory.entries.length} entr${result.memory.entries.length === 1 ? "y" : "ies"}.`
          : "Project memory already contained that knowledge, so no wiki update was needed.";
      },
    });
    enabledToolIds.push("add_memory_entry");
  }

  return {
    hostTools,
    enabledToolIds,
  };
}

export interface HarnessRole {
  name: HarnessSubagentId;
  displayName: string;
  description: string;
  tools: HarnessToolId[];
  prompt: string;
}

export function resolveHarnessSubagents(
  subagentIds: HarnessSubagentId[],
  enabledToolIds: HarnessToolId[],
): HarnessRole[] {
  const enabledToolSet = new Set(enabledToolIds);

  return dedupePreservingOrder(subagentIds).map((subagentId) => {
    const definition = subagentRegistry[subagentId];
    return {
      name: subagentId,
      displayName: definition.displayName,
      description: definition.description,
      tools: definition.toolIds.filter((toolId) => enabledToolSet.has(toolId)),
      prompt: renderPrompt(definition.promptTemplateId, {}),
    };
  });
}

const subagentRegistry: Record<
  HarnessSubagentId,
  {
    displayName: string;
    description: string;
    toolIds: HarnessToolId[];
    promptTemplateId: "subagent.context-analyst" | "subagent.review-author";
  }
> = {
  "context-analyst": {
    displayName: "Context Analyst",
    description: "Gathers evidence from diffs, instructions, and nearby code",
    toolIds: REVIEW_READ_ONLY_TOOL_IDS,
    promptTemplateId: "subagent.context-analyst",
  },
  "review-author": {
    displayName: "Review Author",
    description:
      "Produces platform-ready review findings and discussion dispositions",
    toolIds: REVIEW_READ_ONLY_TOOL_IDS,
    promptTemplateId: "subagent.review-author",
  },
};

function dedupePreservingOrder<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}
