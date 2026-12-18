import { spawn } from "node:child_process";
import { glob } from "glob";
import { z } from "zod";
import { existsSync } from "node:fs";
import { delimiter, matchesGlob, resolve } from "node:path";
import { readWorkspaceFile, workspaceFile } from "./workspace.js";
import type { HostTool } from "../registry.js";
import type { HarnessToolId } from "../types.js";

function validatePattern(pattern: string) {
  if (
    !pattern ||
    /^[!/]/.test(pattern) ||
    /[{}:\\\0]/.test(pattern) ||
    pattern.split("/").includes("..")
  )
    throw new Error("Invalid pattern");
}
const pathInput = z.object({
  path: z.string().min(1),
  offset: z.number().int().nonnegative().optional(),
});
const globInput = z.object({ pattern: z.string().min(1).max(300) });
const searchInput = z.object({
  query: z.string().min(1).max(300),
  pattern: z.string().max(300).optional(),
});

export function repositoryTools(
  root: string | undefined,
  enabled: HarnessToolId[],
  ripgrep: string,
  signal: AbortSignal,
): HostTool[] {
  const tools: HostTool[] = [];
  if (!root) return tools;
  const add = (
    name: HarnessToolId,
    description: string,
    parameters: Record<string, unknown>,
    handler: HostTool["handler"],
  ) => tools.push({ name, description, parameters, handler });
  if (enabled.includes("view"))
    add(
      "view",
      "Read a file in the review workspace",
      {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer", minimum: 0 },
        },
        required: ["path"],
        additionalProperties: false,
      },
      async (args) => {
        const input = pathInput.parse(args);
        return readWorkspaceFile(root, input.path, input.offset);
      },
    );
  if (enabled.includes("glob"))
    add(
      "glob",
      "List repository files matching a glob pattern",
      {
        type: "object",
        properties: { pattern: { type: "string" } },
        required: ["pattern"],
        additionalProperties: false,
      },
      async (args) => {
        const { pattern } = globInput.parse(args);

        validatePattern(pattern);
        const files: string[] = [];
        // Only walk a fixed pattern. A user-supplied prefix can make glob
        // descend through an explicitly named symlink even with follow:false.
        for await (const path of glob.iterate("**/*", {
          cwd: root,
          nodir: true,
          follow: false,
          dot: true,
          posix: true,
          nobrace: true,
          ignore: ["**/.git/**"],
          maxDepth: 30,
          signal,
        })) {
          if (!matchesGlob(path, pattern)) continue;
          try {
            await workspaceFile(root, path);
          } catch {
            continue;
          }
          files.push(path);
          if (files.length === 500) break;
        }
        const result = files.join("\n");
        return files.length === 500
          ? `${result}\n[File list truncated; narrow the glob pattern.]`
          : result;
      },
    );
  if (enabled.includes("rg"))
    add(
      "rg",
      "Search repository files with a regular expression",
      {
        type: "object",
        properties: { query: { type: "string" }, pattern: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
      async (args) => {
        const { query, pattern = "**/*" } = searchInput.parse(args);
        validatePattern(pattern);
        return runSearch(root, query, pattern, ripgrep, signal);
      },
    );
  return tools;
}

// Resolve before changing cwd. In particular Windows searches the child's
// current directory before PATH, which could select an untrusted rg.exe.
function searchExecutable(command: string) {
  const name =
    process.platform === "win32" && !/\.exe$/i.test(command)
      ? command + ".exe"
      : command;
  if (/[\\/]/.test(name)) return resolve(name);
  const path = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => resolve(dir, name))
    .find((candidate) => existsSync(candidate));
  if (!path) throw new Error("ripgrep not found. Set REVIEWPHIN_RIPGREP_PATH.");
  return path;
}
async function runSearch(
  root: string,
  query: string,
  pattern: string,
  ripgrep: string,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      searchExecutable(ripgrep),
      [
        "--line-number",
        "--no-heading",
        "--color",
        "never",
        "--hidden",
        "--glob",
        pattern,
        "--iglob",
        "!.git/**",
        "--iglob",
        "!**/.git/**",
        "--iglob",
        "!**/.git",
        "--no-config",
        "--no-follow",
        "--",
        query,
        ".",
      ],
      {
        cwd: root,
        windowsHide: true,
        signal,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Search timed out"));
    }, 15000);
    child.stdout.on("data", (chunk: Buffer) => {
      const available = Math.max(0, 100000 - bytes);
      chunks.push(chunk.subarray(0, available));
      bytes += chunk.length;
      if (bytes > 100000) {
        truncated = true;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString().slice(0, 2000 - stderr.length);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        error.code === "ENOENT"
          ? new Error("ripgrep not found. Set REVIEWPHIN_RIPGREP_PATH.")
          : error,
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!truncated && code !== 0 && code !== 1) {
        reject(new Error(`Search failed: ${stderr.slice(0, 2000)}`));
        return;
      }
      resolve(
        Buffer.concat(chunks).toString("utf8") +
          (truncated ? "\n[Search output truncated; narrow the search.]" : ""),
      );
    });
  });
}
